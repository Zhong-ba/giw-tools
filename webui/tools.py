from dataclasses import dataclass
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
from typing import Annotated, Callable, Literal

from pydantic import BaseModel, ConfigDict, Field, JsonValue, StringConstraints, field_validator

from dataSource import ROOT
import toolLog as report


# Image asset features (icon generation) need an up-to-date texture extraction; set to True once one is available.
IMAGE_ASSETS = False
IMAGE_FIELDS = ('element', 'generate_icons')

LANGUAGES = ('CHS', 'CHT', 'DE', 'EN', 'ES', 'FR', 'ID', 'JP', 'KR', 'PT', 'RU', 'TH', 'VI', 'TR', 'IT')


class Inputs(BaseModel):
    model_config = ConfigDict(extra='forbid')


class LanguageInputs(Inputs):
    text: str = Field(min_length=1, max_length=20000, title='Text to look up',
                      description='An exact name or phrase from the selected language TextMap.')
    input_lang: Literal['CHS', 'CHT', 'DE', 'EN', 'ES', 'FR', 'ID', 'JP', 'KR', 'PT', 'RU', 'TH', 'VI', 'TR', 'IT'] = Field(default='EN', title='Input language')
    translation: bool = Field(default=True, title='Include translation fields')
    romanization: bool = Field(default=True, title='Include romanization fields')

    @field_validator('text')
    @classmethod
    def nonempty_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError('Enter text to look up.')
        return value


class RedirectInputs(Inputs):
    lines: str = Field(min_length=1, max_length=50000, title='Redirects',
                       description='One source%%%target pair per line. Blank lines are ignored.')

    @field_validator('lines')
    @classmethod
    def valid_lines(cls, value: str) -> str:
        lines = [line.strip() for line in value.splitlines() if line.strip()]
        if not lines or len(lines) > 500:
            raise ValueError('Enter between 1 and 500 redirects.')
        for index, line in enumerate(lines, 1):
            parts = line.split('%%%')
            if len(parts) != 2 or not all(part.strip() for part in parts):
                raise ValueError(f'Line {index} must contain source%%%target.')
            if not re.sub(r'[^\w\s]', '', parts[0]).strip():
                raise ValueError(f'Line {index} needs a source with letters or numbers.')
        return '\n'.join(lines)


def _hide_image_fields(schema: dict) -> None:
    if not IMAGE_ASSETS:
        for field in IMAGE_FIELDS:
            schema.get('properties', {}).pop(field, None)


class CharacterInputs(Inputs):
    model_config = ConfigDict(extra='forbid', json_schema_extra=_hide_image_fields)

    character_id: int = Field(ge=1, le=999999999, title='Character')
    version: str = Field(min_length=1, max_length=32, title='Introduced in version',
                         description='Used in the generated Change History templates. All-element Traveler jobs look '
                                     'up the release version separately for each element.')
    element: Literal['Pyro', 'Hydro', 'Anemo', 'Electro', 'Dendro', 'Cryo', 'Geo'] = Field(default='Pyro', title='Icon background element')
    generate_icons: bool = Field(default=False, title='Generate talent and constellation icons',
                                 description='Requires local extracted textures and talent backgrounds.')
    natlan: bool = Field(default=False, title='Nightsoul')
    nodkrai: bool = Field(default=False, title='Moonsign')
    hexerei: bool = Field(default=False, title="Hexerei")
    stellar: bool = Field(default=False, title='Stellar')
    traveler: bool = Field(default=False, title='Traveler',
                           description='Detected automatically for Aether and Lumine. Generates every complete elemental '
                                       'kit in separate folders unless a skill depot override selects one.')
    skill_depot: int | None = Field(default=None, ge=1, title='Skill depot override',
                                   description='Optional advanced override. For Traveler, selects one elemental kit '
                                               'instead of generating all seven.')
    attribute_scaling: bool = Field(default=True, title='Include Attribute Scaling',
                                    description='Fills the talent pages\' Attribute Scaling sections. Requires Node.js.')
    advanced_properties: bool = Field(default=True, title='Include Advanced Properties',
                                      description='Fills the Advanced Properties of the talent pages, and of the passive '
                                                  'and constellation pages that deal damage, from the attack data. '
                                                  'Review titles and remove attacks the wiki does not list.')
    particle_generation: bool = Field(default=True, title='Include Particle Generation',
                                      description='Adds reviewed particle notes to the Elemental Skill and enables '
                                                  'Energy/Data output. Unreviewed cases only produce a JSON review report.')
    data_pages: bool = Field(default=True, title='Update Combat Data Pages',
                             description='Adds the character to the current revisions of the Elemental Gauge, Internal '
                                         'Cooldown, Area of Effect, Hitlag, Targeting and Energy data pages. The first '
                                         'five require Advanced Properties; Energy requires Particle Generation. '
                                         'Review the generated rows before posting.')
    update_existing: bool = Field(default=False, title='Update Existing Entries',
                                 description="Replaces this character's existing combat data rows. Requires Update Combat "
                                             'Data Pages; review carefully because wiki edits and notes may be replaced.')
    normal_attack: int = Field(default=11, ge=1, le=15, title='Normal Attack')
    elemental_skill: int = Field(default=13, ge=1, le=15, title='Elemental Skill')
    elemental_burst: int = Field(default=13, ge=1, le=15, title='Elemental Burst')

    @field_validator('generate_icons')
    @classmethod
    def icons_available(cls, value: bool) -> bool:
        if value and not IMAGE_ASSETS:
            raise ValueError('Icon generation is disabled until an updated texture extraction is available.')
        return value


class ScalingInputs(Inputs):
    character_id: int = Field(ge=1, le=999999999, title='Character')
    normal_attack: int = Field(default=11, ge=1, le=15, title='Normal Attack')
    elemental_skill: int = Field(default=13, ge=1, le=15, title='Elemental Skill')
    elemental_burst: int = Field(default=13, ge=1, le=15, title='Elemental Burst')


class EnemyInputs(Inputs):
    enemy_ids: list[int] = Field(min_length=1, max_length=2000, title='Enemies',
                                 description='Each selected enemy gets a page (one per name) and a row in the stat tables.')
    version: str = Field(min_length=1, max_length=32, title='Introduced in version',
                         description='Used in the generated Change History templates.')


class EnemyAIInputs(Inputs):
    enemy_ids: list[Annotated[int, Field(gt=0)]] = Field(
        min_length=1, max_length=2000, title='Enemies',
        description='Select exact monster IDs. Variants with the same name can use different skills.')


class FishingInputs(Inputs):
    pool_ids: list[int] = Field(min_length=1, max_length=2000, title='Fishing Point',
                                description='Generate Fishing Point pages.')


class BountyInputs(Inputs):
    bounty_ids: list[int] = Field(min_length=1, max_length=2000, title='Bounties',
                                  description='Player\'s Choice bounties, grouped by region as on Bounty/List.')


class CookingInputs(Inputs):
    images: Literal['none', 'missing', 'all'] = Field(
        default='none', title='Dial images',
        description='Also draw the dial images: none, only those missing from the English wiki, or every combination in use.')


class PreviewClip(Inputs):
    upload: str = Field(pattern=r'^[0-9a-f]{32}$', title='Uploaded MP4 or image')
    name: str = Field(min_length=1, max_length=200, title='File name on the wiki, without extension')
    kind: Literal['preview', 'idle'] = 'preview'
    extension: str = Field(default='', pattern=r'^(|[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg])$', title='Extension of a still image',
                           description='png, jpg or jpeg for an image, which is used as it is; empty for an MP4.')

    @field_validator('name')
    @classmethod
    def usable_name(cls, value: str) -> str:
        # Files keep the name they were uploaded with, so a name that cannot be used is refused, not changed.
        if not value.strip(' ._') or re.search(r'[#<>\[\]|{}:/\\?*"\x00-\x1f]', value):
            raise ValueError('File names cannot be empty or contain # < > [ ] | { } : / \\ ? * or quotes.')
        return value


class PreviewGifInputs(Inputs):
    type: Literal['character', 'enemy'] = 'enemy'
    name: str = Field(min_length=1, max_length=120, title='Character or enemy')
    subject: str = Field(default='', max_length=120, title='Category subject',
                         description='The <subject> of its preview categories; the name when empty.')
    category_pages: list[Annotated[str, StringConstraints(max_length=200)]] = Field(
        default_factory=list, max_length=10, title='Category pages to create',
        description='Preview categories of the character or enemy that the wiki does not have yet.')
    clips: list[PreviewClip] = Field(min_length=1, max_length=20, title='Clips')

    @field_validator('name', 'subject')
    @classmethod
    def usable_title(cls, value: str) -> str:
        value = re.sub(r'\s+', ' ', value).strip()
        if re.search(r'[#<>\[\]|{}\x00-\x1f]', value):
            raise ValueError('Character, enemy and category names cannot contain # < > [ ] | { }.')
        return value

    @field_validator('name')
    @classmethod
    def named_subject(cls, value: str) -> str:
        if not value:
            raise ValueError('Choose the character or enemy these previews are for.')
        return value

    @field_validator('clips')
    @classmethod
    def distinct_clips(cls, value: list[PreviewClip]) -> list[PreviewClip]:
        # The first letter of a wiki title is case-insensitive, and Windows folders ignore case entirely.
        # An image may share its name with a video.
        names = [(clip.name.casefold(), bool(clip.extension)) for clip in value]
        repeated = next((clip.name for clip, name in zip(value, names) if names.count(name) > 1), None)
        if repeated:
            raise ValueError(f'Two files are named "{repeated}". Rename one and add it again.')
        if len({clip.upload for clip in value}) < len(value):
            raise ValueError('The same upload was added twice.')
        return value


StartDate = Annotated[str, StringConstraints(pattern=r'^\d{4}-\d{2}-\d{2}$')]


class AbyssInputs(Inputs):
    starts: list[StartDate] = Field(default_factory=list, max_length=200, title='Rotations',
                                    description='Each selected rotation gets a page, titled by its start date. '
                                                'None selected means the newest rotation in the data.',
                                    json_schema_extra={'periods': 'abyss'})
    version: str = Field(default='', max_length=32, title='Start version',
                         description='The header\'s startVersion. When empty, each page uses the version live at its '
                                     'start, per the wiki\'s Date to Version.')


class StygianInputs(Inputs):
    starts: list[StartDate] = Field(default_factory=list, max_length=50, title='Events',
                                    description='Each selected event gets a page, titled by its start date. '
                                                'None selected means the newest event in the data.',
                                    json_schema_extra={'periods': 'stygian'})
    version: str = Field(default='', max_length=32, title='Version',
                         description='The event\'s version and Change History. When empty, each page uses the version '
                                     'live at its start, per the wiki\'s Date to Version.')


class TheaterInputs(Inputs):
    starts: list[StartDate] = Field(default_factory=list, max_length=100, title='Seasons',
                                    description='Each selected season gets a page, titled by its start date. '
                                                'None selected means the newest season in the data.',
                                    json_schema_extra={'periods': 'theater'})
    version: str = Field(default='', max_length=32, title='Start version',
                         description='The header\'s startVersion. When empty, each page uses the version live at its '
                                     'start, per the wiki\'s Date to Version.')


def other_languages(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = LanguageInputs.model_validate(parameters)
    import OLGen

    # The resident worker redirects legacy OL calls to the persistent index.
    OLGen.load_data()
    result = OLGen.gen_ol(inputs.text, inputs.input_lang, inputs.translation, inputs.romanization)
    if result == 'Not found.':
        raise ValueError(f'Text was not found in the {inputs.input_lang} TextMap. Use an exact match.')
    (output / 'Other Languages.wikitext').write_text(result, encoding='utf-8')


def redirects(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = RedirectInputs.model_validate(parameters)
    from utils.redirect import main_redirect

    for line in report.track(inputs.lines.splitlines(), 'Writing redirects'):
        source, target = line.split('%%%')
        main_redirect(source.strip(), target.strip())


def character_kit(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = CharacterInputs.model_validate(parameters)
    report.stage(f'Loading Character Kit: {inputs.character_id}')
    from getConfig import CONFIG

    if inputs.generate_icons:
        for name, directory in (('textures', CONFIG.IMAGE_PATH), ('talent backgrounds', CONFIG.TALENT_BG_PATH)):
            if not directory:
                raise FileNotFoundError(f'No {name} directory is configured, so icons cannot be generated.')
            if not Path(directory).is_dir():
                raise FileNotFoundError(f'Configured {name} directory does not exist: {directory}')
    arguments = [
        str(ROOT / 'parseCharKit.py'), '--id', str(inputs.character_id),
        '--ver', inputs.version, '--elem', inputs.element, '--nodetect', 'True',
    ]
    for option in ('natlan', 'nodkrai', 'hexerei', 'stellar'):
        if getattr(inputs, option):
            arguments.extend([f'--{option}', 'True'])
    if inputs.generate_icons:
        arguments.extend(['--files', 'True'])
    if inputs.traveler:
        arguments.extend(['--traveler', '1'])
    if inputs.skill_depot is not None:
        arguments.extend(['--skilldepot', str(inputs.skill_depot)])
    if inputs.attribute_scaling:
        arguments.extend(['--levels', str(inputs.normal_attack), str(inputs.elemental_skill), str(inputs.elemental_burst)])
    else:
        arguments.extend(['--noscaling', 'True'])
    if not inputs.advanced_properties:
        arguments.extend(['--noap', 'True'])
    if not inputs.particle_generation:
        arguments.append('--noparticles')
    if not inputs.data_pages:
        arguments.extend(['--nodatapages', 'True'])
    elif inputs.update_existing:
        arguments.append('--updateexisting')
    sys.argv = arguments
    runpy.run_path(str(ROOT / 'parseCharKit.py'), run_name='__main__')

    pages = [path for path in output.rglob('*.wikitext') if 'Redirects' not in path.relative_to(output).parts]
    if not pages:
        raise RuntimeError('The character tool did not produce any pages.')
    if inputs.generate_icons:
        images = {path.name for path in output.rglob('*.png')}
        for page in pages:
            if page.name == 'NA.wikitext' and page.parent.name == 'Skills':
                continue
            match = re.search(r'^\|image\s*=\s*(.+?\.png)\s*$', page.read_text(encoding='utf-8'), re.MULTILINE)
            if match:
                filename = match.group(1).replace(':', '').replace('"', '').replace('?', '')
                if filename not in images:
                    raise RuntimeError(f'Icon generation failed for {filename}. See the job log for missing assets.')


def attribute_scaling(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = ScalingInputs.model_validate(parameters)
    from talentScaling import talent_scaling

    talents = talent_scaling(inputs.character_id, inputs.normal_attack, inputs.elemental_skill, inputs.elemental_burst)
    for number, (_, name, template) in enumerate(report.track(talents, 'Writing talent scaling tables'), 1):
        filename = f'{number} - {UNSAFE_FILENAME.sub("", name).strip()}.wikitext'
        (output / filename).write_text(template + '\n', encoding='utf-8')

UNSAFE_FILENAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def enemy(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = EnemyInputs.model_validate(parameters)
    report.stage(f'Loading {len(inputs.enemy_ids)} selected enemies')
    from types import SimpleNamespace
    import OLGen
    from utils.enemies import parse_enemies

    OLGen.load_data()
    count = parse_enemies(SimpleNamespace(ver=inputs.version), OLGen.gen_ol, inputs.enemy_ids, icons=IMAGE_ASSETS,
                          stats_file='Enemy Stats.wikitext')
    report.info(f'Generated {count} enemy page{"" if count == 1 else "s"}.')


def enemy_ai(output: Path, parameters: dict[str, JsonValue]) -> None:
    from getConfig import CONFIG
    from utils.enemyAI import write_ai_drafts

    inputs = EnemyAIInputs.model_validate(parameters)
    count = write_ai_drafts(output, Path(CONFIG.BIN_PATH), inputs.enemy_ids, structured=True,
                            repo_root=Path(CONFIG.EXCEL_PATH).parent)
    report.info(f'Generated {count} AI Logic draft(s).')


def fishing_points(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = FishingInputs.model_validate(parameters)
    from utils.fishing import write_fishing_points

    count = write_fishing_points(inputs.pool_ids, str(output))
    report.info(f'Generated {count} fishing point page{"" if count == 1 else "s"}.')


def bounties(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = BountyInputs.model_validate(parameters)
    from utils.hunting import bounties_wikitext

    text = bounties_wikitext(inputs.bounty_ids)
    report.stage('Writing bounty output')
    (output / 'Bounties.wikitext').write_text(text + '\n', encoding='utf-8')


def fish_weights(output: Path, parameters: dict[str, JsonValue]) -> None:
    Inputs.model_validate(parameters)
    from utils.fishing import write_fish_weights

    count = write_fish_weights(str(output))
    report.info(f'Wrote spawn weights for {count} fish.')


def character_data(output: Path, parameters: dict[str, JsonValue]) -> None:
    Inputs.model_validate(parameters)
    from utils.charasc import write_character_data

    characters, talents = write_character_data(str(output))
    report.info(f'Wrote ascension data for {characters} characters and talent materials for {talents} entries.')


def particle_audit(output: Path, parameters: dict[str, JsonValue]) -> None:
    Inputs.model_validate(parameters)
    from particleAudit import audit_coverage

    report.stage('Auditing particle coverage')
    result = audit_coverage()
    (output / 'Particle Coverage Audit.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    report.info(json.dumps(result['summary']))
    report.info('Primary blockers: ' + json.dumps(result['primary_blockers']))
    if result['summary']['error']:
        raise RuntimeError(f'Particle audit contains {result["summary"]["error"]} extraction errors; review the JSON report.')


def manual_cooking(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = CookingInputs.model_validate(parameters)
    from utils.cooking import cooking_qte_2, parse_cooking_qte

    parse_cooking_qte()
    if inputs.images != 'none':
        drawn = cooking_qte_2(only_missing=inputs.images == 'missing')
        report.info(f'Processed {len(drawn)} dial images.')
    else:
        report.info('Dial image generation disabled by request.')


def spiral_abyss(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = AbyssInputs.model_validate(parameters)
    from utils.abyss import write_abyss_page

    for start in report.track(list(dict.fromkeys(inputs.starts)) or [None], 'Generating Spiral Abyss rotations'):
        write_abyss_page(start, inputs.version.strip(), str(output))


def stygian_onslaught(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = StygianInputs.model_validate(parameters)
    import OLGen
    from utils.stygian import write_stygian_page

    OLGen.load_data()
    for start in report.track(list(dict.fromkeys(inputs.starts)) or [None], 'Generating Stygian Onslaught events'):
        write_stygian_page(start, inputs.version.strip(), str(output))


def imaginarium_theater(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = TheaterInputs.model_validate(parameters)
    from utils.theater import write_theater_page

    for start in report.track(list(dict.fromkeys(inputs.starts)) or [None], 'Generating Imaginarium Theater seasons'):
        write_theater_page(start, inputs.version.strip(), str(output))


def preview_gif(output: Path, parameters: dict[str, JsonValue]) -> None:
    inputs = PreviewGifInputs.model_validate(parameters)
    from utils.wikiPreviews import CATEGORY_PAGES, file_page, own_categories
    from utils.files import write_file_pages
    from utils.pageinfo import pageinfo
    from utils.previewGif import WIKI_UPLOAD_BYTES, Encoder, encoders, probe, probe_image

    tools = encoders() if any(not clip.extension for clip in inputs.clips) else None
    subject = inputs.subject or inputs.name
    failed, done = [], []
    for number, clip in enumerate(inputs.clips, 1):
        source = output.parent / 'input' / clip.upload
        stage = f'File {number} of {len(inputs.clips)}: {clip.name}'
        report.stage(stage, len(inputs.clips))
        report.advance(number - 1)
        if clip.extension:
            image = output / f'{clip.name}.{clip.extension}'
            try:
                kind, width, height = probe_image(source, clip.extension)
                write_file_pages(output, {image.name: file_page(inputs.type, subject, 'image', image.suffix)})
                source.replace(image)
            except (OSError, ValueError) as error:
                source.unlink(missing_ok=True)
                failed.append(image.name)
                report.warning(f'{image.name}: {error}')
                continue
            done.append('image')
            size = image.stat().st_size
            report.info(f'{image.name}: {width}x{height} {kind.upper()}, {size / 1e6:.2f} MB, unchanged.')
            if size > WIKI_UPLOAD_BYTES:
                report.warning(f'{image.name} is {size / 1048576:.1f} MB, over the 10 MB the wiki accepts. '
                               'It must be compressed before it can be uploaded.')
            continue
        gif, video = output / f'{clip.name}.gif', output / f'{clip.name}.mp4'
        try:
            details = probe(source, tools)
            result = Encoder(details, output.parent, tools, lambda text: report.advance(number - 1, text)).convert(gif)
            pages = {path.name: file_page(inputs.type, subject, clip.kind, path.suffix) for path in (gif, video)}
            write_file_pages(output, pages)
            source.replace(video)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            # One bad clip must not lose the others.
            for path in (gif, video, source):
                path.unlink(missing_ok=True)
            failed.append(clip.name)
            report.warning(f'{clip.name}: {error}')
            continue
        done.append(clip.kind)
        report.info(f'{gif.name}: {result.width}x{result.height}, {result.fps:g} fps, {result.frames} frames, '
                    f'{result.size / 1e6:.2f} MB, {result.encoder} at quality {result.quality} '
                    f'(from {details.width}x{details.height}, {details.fps:.4g} fps, {details.duration:.1f} s).')
        if video.stat().st_size > WIKI_UPLOAD_BYTES:
            report.warning(f'{video.name} is {video.stat().st_size / 1048576:.1f} MB, over the 10 MB the wiki accepts. '
                           'Its GIF is fine, but the MP4 must be compressed before it can be uploaded.')
    if not done:
        raise RuntimeError(f'None of the {len(failed)} files could be used. Open the log for the reasons.'
                           if len(failed) > 1 else 'The file could not be used. Open the log for the reason.')
    # Only categories these files are in, whatever was asked for.
    used = [name for kind in dict.fromkeys(done) for name in own_categories(inputs.type, subject, kind)]
    for name in dict.fromkeys(inputs.category_pages):
        if name in used:
            (output / f'{UNSAFE_FILENAME.sub("", f"Category {name}")}.wikitext').write_text(
                pageinfo(f'Category:{name}') + CATEGORY_PAGES[inputs.type] + '\n', encoding='utf-8')
    if failed:
        report.warning(f'{len(failed)} of {len(inputs.clips)} files could not be used: {", ".join(failed)}.')


@dataclass(frozen=True)
class Tool:
    id: str
    name: str
    category: str
    description: str
    model: type[Inputs]
    execute: Callable[[Path, dict[str, JsonValue]], None] | None
    requires_dataset: bool = True
    hidden: bool = False
    # Runs in the separate lane for long video encodes.
    media: bool = False
    # The upload IDs in the tool's parameters, moved to the job's input folder.
    uploads: Callable[[dict[str, JsonValue]], list[str]] | None = None


TOOLS = {
    tool.id: tool for tool in (
        Tool('character-kit', 'Character Kit', 'Characters',
             'Generate talent, passive, and constellation pages'
             + (', with optional icons.' if IMAGE_ASSETS else '.'),
             CharacterInputs, character_kit),
        Tool('attribute-scaling', 'Attribute Scaling', 'Characters',
             'Generate the Talent Scaling tables for a character\'s Attribute Scaling sections.',
             ScalingInputs, attribute_scaling),
        Tool('character-data', 'Character Data', 'Characters',
             'Generate Module:Character Ascensions and Stats/data and Module:Talent Upgrade/data for every character.',
             Inputs, character_data),
        Tool('particle-audit', 'Particle Coverage Audit', 'Characters',
             'Audit particle-generation coverage for every character and skill depot, grouped by review blocker.',
             Inputs, particle_audit, hidden=True),
        Tool('enemy', 'Enemy', 'Enemies',
             'Generate pages and stat tables for any enemies, or those added between two versions.',
             EnemyInputs, enemy),
        Tool('enemy-ai', 'Enemy AI Logic', 'Enemies',
             'Review and edit AI Logic tables for selected monster IDs. Copy wikitext when ready.',
             EnemyAIInputs, enemy_ai),
        Tool('spiral-abyss', 'Spiral Abyss', 'Enemies',
             'Generate a Spiral Abyss/Floors page with Ley Line Disorder and each chamber\'s level, target and enemies.',
             AbyssInputs, spiral_abyss),
        Tool('imaginarium-theater', 'Imaginarium Theater', 'Enemies',
             'Generate an Imaginarium Theater season page with each act\'s battles, stage effects, objectives, levels and enemies.',
             TheaterInputs, imaginarium_theater),
        Tool('stygian-onslaught', 'Stygian Onslaught', 'Enemies',
             'Generate a Stygian Onslaught event page with each difficulty\'s lineup, mechanics, descriptions and rewards.',
             StygianInputs, stygian_onslaught),
        Tool('fishing-point', 'Fishing Point', 'World',
             'Generate Fishing Point pages with their fish, area and limits, for any points or those added between two versions.',
             FishingInputs, fishing_points),
        Tool('fish-weights', 'Fish Weights', 'World',
             'Generate Module:Fishing Point Fish List/data with the spawn weight of every fish at fishing points.',
             Inputs, fish_weights),
        Tool('manual-cooking', 'Manual Cooking Data', 'World',
             'Generate Module:Manual Cooking/data and, optionally, the dial images it links to.',
             CookingInputs, manual_cooking),
        Tool('bounties', 'Bounties', 'World',
             'Generate Player\'s Choice bounty entries for the Bounty/List page.',
             BountyInputs, bounties),
        Tool('other-languages', 'Other Languages', 'Utilities',
             'Generate an Other Languages template based on the current data source.',
             LanguageInputs, other_languages),
        Tool('binoutput-viewer', 'BinOutput Viewer', 'Utilities',
             'Browse BinOutput JSON files, or find files relevant to a character, enemy, or gadget.',
             Inputs, None),
        Tool('preview-gif', 'Preview GIF Export', 'Utilities',
             'Convert character and enemy preview MP4s to the best looking GIFs under 10 MB, or add still images, with their wiki file pages.',
             PreviewGifInputs, preview_gif, requires_dataset=False, media=True,
             uploads=lambda parameters: [clip['upload'] for clip in parameters['clips']]),
        Tool('redirects', 'Redirect Builder', 'Utilities',
             'Create a batch of wiki redirect pages from simple source and target pairs.',
             RedirectInputs, redirects, requires_dataset=False),
    )
}
