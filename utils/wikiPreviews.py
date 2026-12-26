'''File page text and categories for preview GIFs, MP4s and still images, following the wiki's existing files.

Enemies: attack previews are in "<subject> Attack Preview GIFs" / "... Videos". The subject is usually the enemy's name,
but weekly bosses use their domain or challenge ("Enter the Golden House" for Childe) and some enemies a shorter name.
Idle animations all share "Enemy Idle GIFs" / "Enemy Idle Videos".

Characters: previews of talents and constellations are in "<character> Talent Preview GIFs" / "... Videos" and
"<character> Talent Previews", and idles in "<character> Idle GIFs" / "... Videos". Each also has a shared category.

Still images: characters have "<character> Talent Preview Images". Enemies have no such category, and the template of
their category pages does not know one, so images go in "<subject> Attack Previews", which holds the other two.
'''
from collections import Counter
import json
from pathlib import Path
import re
import time
import urllib.error
import urllib.parse
import urllib.request

from wikiVersion import API, HEADERS

MEDIA = {'.gif': 'GIFs', '.mp4': 'Videos'}
# The categories of each type and kind of preview, in the order the wiki lists them. <X> is the subject, <M> the media.
CATEGORIES = {
    'enemy': {'preview': ('<X> Attack Preview <M>',), 'idle': ('Enemy Idle <M>',),
              'image': ('<X> Attack Previews',)},
    'character': {'preview': ('<X> Talent Preview <M>', '<X> Talent Previews', 'Talent Preview <M>', 'Talent Previews'),
                  'idle': ('Character Idle <M>', '<X> Idle <M>'),
                  'image': ('<X> Talent Preview Images', '<X> Talent Previews', 'Talent Preview Images', 'Talent Previews')},
}
# The whole text of every "<subject> ..." category page above.
CATEGORY_PAGES = {'enemy': '{{Category Enemy Media}}', 'character': '{{Category Character Media}}'}


def categories(kind_of, subject, kind, suffix):
    '''Categories of one file, e.g. ("enemy", "Hilichurl", "preview", ".gif") -> ["Hilichurl Attack Preview GIFs"].'''
    return [name.replace('<M>', MEDIA.get(suffix, '')).replace('<X>', subject) for name in CATEGORIES[kind_of][kind]]


def own_categories(kind_of, subject, kind):
    '''The categories of a kind of preview that belong to the subject alone, for all its files.'''
    return list(dict.fromkeys(name.replace('<M>', media).replace('<X>', subject)
                              for media in MEDIA.values() for name in CATEGORIES[kind_of][kind] if '<X>' in name))


def file_page(kind_of, subject, kind, suffix):
    '''The File page text the wiki's newest previews use.'''
    lines = ['|categories = ' + ';'.join(categories(kind_of, subject, kind, suffix))]
    if kind_of == 'character':
        lines.append(f'|characters = {subject}')
    return '==Summary==\n{{File\n' + '\n'.join(lines) + '\n}}\n\n==Licensing==\n{{Fairuse}}'


def _query(**parameters):
    query = urllib.parse.urlencode({'action': 'query', 'format': 'json', 'formatversion': 2, **parameters})
    request = urllib.request.Request(f'{API}?{query}', headers=HEADERS)
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code != 429 or attempt == 2:
                raise
            wait = error.headers.get('Retry-After') or ''
            time.sleep(min(int(wait) if wait.isdigit() else 2 * (attempt + 1), 5))


def _subject(kind_of, title):
    '''The subject a "Category:<subject> ..." title is for, or None.'''
    for names in CATEGORIES[kind_of].values():
        for name in names:
            pattern = re.escape(name).replace('<X>', '(.+)').replace('<M>', '(?:GIFs|Videos)')
            match = '<X>' in name and re.fullmatch(f'Category:{pattern}', title)
            if match:
                return match[1]
    return None


def find_categories(kind_of, subject, follow=True):
    '''(subject, {category: in use}) of a name's own preview categories.

    Follows category redirects ("Childe" -> "Enter the Golden House"). Categories without files are not in use, unless
    they are pages holding other categories.'''
    used, target = set(), subject
    wanted = [name for kind in CATEGORIES[kind_of] for name in own_categories(kind_of, subject, kind)]
    data = _query(titles='|'.join(f'Category:{name}' for name in wanted), redirects=1, prop='categoryinfo').get('query', {})
    for page in data.get('pages', []):
        found = _subject(kind_of, page.get('title', ''))
        info = page.get('categoryinfo', {})
        if found and info.get('files', 0) > 0:
            used.add(page['title'].split(':', 1)[1])
            target = found
        elif found and info.get('subcats', 0) > 0 and not page.get('missing'):
            used.add(page['title'].split(':', 1)[1])
    if target != subject and follow:
        # Not every category of the old name redirects, so ask for those of the new one.
        return find_categories(kind_of, target, follow=False)
    return target, {name: name in used for kind in CATEGORIES[kind_of] for name in own_categories(kind_of, target, kind)}


def article_subjects(kind_of, name):
    '''(article title, subjects of the previews shown on it, most used first), following redirects.'''
    counts, resume, title = Counter(), {}, name
    # Asked for alone: with its images, the answer below mixes in redirects of the image files.
    for item in _query(titles=name, redirects=1).get('query', {}).get('redirects', []):
        title = item['to'].split('#')[0]
    for _ in range(6):
        data = _query(generator='images', titles=title, gimlimit=500, prop='categories', cllimit=500, **resume)
        for page in data.get('query', {}).get('pages', []):
            counts.update({found for item in page.get('categories', []) if (found := _subject(kind_of, item['title']))})
        resume = data.get('continue')
        if not resume:
            break
    return title, [subject for subject, _ in counts.most_common()]


def category_files(names):
    '''Names, with extension, of the files already in the given categories.'''
    files = set()
    for name in names:
        data = _query(list='categorymembers', cmtitle=f'Category:{name}', cmtype='file', cmlimit=500)
        files.update(item['title'].split(':', 1)[1] for item in data.get('query', {}).get('categorymembers', []))
    return sorted(files)


def preview_conventions(kind_of, name, exact=False):
    '''How the wiki files the previews of an enemy or character: subject, categories of its own and files already there.

    `exact` takes the name as the category's, only following category redirects.'''
    name = re.sub(r'\s+', ' ', name).strip()
    subject, used = find_categories(kind_of, name)
    subjects = [subject]
    if not any(used.values()) and not exact:
        title, shown = article_subjects(kind_of, name)
        for candidate in [*shown[:1], title]:
            if candidate != name:
                subject, used = find_categories(kind_of, candidate)
                if any(used.values()):
                    subjects = list(dict.fromkeys([subject, *shown]))
                    break
        else:
            # A new character still goes by its article's title.
            subject, used = find_categories(kind_of, title) if kind_of == 'character' and title != name else (name, used)
            subjects = [subject]
    if not any(used.values()):
        used = {category: False for kind in CATEGORIES[kind_of] for category in own_categories(kind_of, subject, kind)}
    # "<X> Talent Previews" repeats the files of the character's other categories.
    files = category_files(category for category, some in used.items() if some and not category.endswith(' Talent Previews'))
    return {'name': name, 'subject': subject, 'subjects': subjects, 'files': files,
            'categories': {kind: [{'title': category, 'exists': used[category]} for category in own_categories(kind_of, subject, kind)]
                           for kind in CATEGORIES[kind_of]}}


def character_talents(excel):
    '''{character: names of its talents and constellations}, to recognize what a preview file shows.'''
    def table(name):
        return json.loads((Path(excel) / f'{name}.json').read_text(encoding='utf-8'))

    def names(name, key):
        return {row[key]: row['NameTextMapHash'] for row in table(name)
                if isinstance(row.get('NameTextMapHash'), str) and key in row}

    skills, passives = names('AvatarSkillExcelConfigData', 'Id'), names('ProudSkillExcelConfigData', 'ProudSkillGroupId')
    constellations = names('AvatarTalentExcelConfigData', 'TalentId')
    depots = {row['Id']: row for row in table('AvatarSkillDepotExcelConfigData')}
    result = {}
    for avatar in table('AvatarExcelConfigData'):
        character = avatar.get('NameTextMapHash')
        # Later IDs are trial copies and tests.
        if not isinstance(character, str) or not 10000002 <= avatar.get('Id', 0) < 10000900:
            continue
        found = result.setdefault(character, set())
        for depot in {avatar.get('SkillDepotId'), *(avatar.get('CandSkillDepotIds') or [])}:
            row = depots.get(depot, {})
            found.update(skills.get(skill) for skill in [*(row.get('Skills') or []), row.get('EnergySkill')])
            found.update(passives.get(item.get('ProudSkillGroupId')) for item in row.get('InherentProudSkillOpens') or [])
            found.update(constellations.get(talent) for talent in row.get('Talents') or [])
    # "Normal Attack: Ceremonial Bladework" files are named after the second part.
    return {character: sorted({name.removeprefix('Normal Attack: ') for name in found if name})
            for character, found in sorted(result.items()) if any(found)}
