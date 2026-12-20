/**
 * VE-A58: the extension asks the disk which file a project path opens
 * (src/diskNames.ts DiskProbe), so a crafted name never lands on a file this
 * folder keeps: the local AI and tool settings (.claude/, .mcp.json,
 * AGENTS.md, env files) or Hiveku's own files (soul.md, connected_tools.md,
 * data/marketing/, the left-out record).
 *
 * These are the probe's unit tests, each fold on an injected disk
 * (test/helpers/folding-disk.mjs memoryDisk): a long s, an 8.3 short name,
 * letter case A to Z, ino 0, ENOENT, a disk that keeps case, a hard link, an
 * entry made during the operation, an unreadable folder and file ids past
 * 2^53. Then keptPathOnDisk on top of it, and the static rule for
 * look-alike names (foldName, isIgnoredPath, isServerManagedLookAlike),
 * which holds before the kept file exists. The write paths themselves run
 * end to end in test/server-managed-kept.test.mjs ("crafted names").
 *
 * Runs against the compiled extension (npm test compiles first).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOut } from './helpers/load.mjs';
import { memoryDisk, shortName } from './helpers/folding-disk.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { DiskProbe, UNKNOWN_ON_DISK, foldName, diskProbe, realProbeFs, windowsCannotStore } = loadOut('diskNames');
const { keptPathOnDisk, isKeptHere, isKeptPath, isIgnoredPath, isServerManagedLookAlike, landingWords, beforeStreams } = loadOut('workspace');
const { extractedOnDisk } = loadOut('scm');

const ROOT = path.resolve('/site');
const NONE = new Set();

/** A site folder as a Mac or Windows disk would hold it, with Hiveku's own files and local settings. */
const SITE = {
  'soul.md': { ino: 11 },
  'connected_tools.md': { ino: 12 },
  '.mcp.json': { ino: 13 },
  'AGENTS.md': { ino: 14 },
  '.claude': { ino: 20 },
  '.claude/settings.json': { ino: 21 },
  data: { ino: 30 },
  'data/marketing': { ino: 31 },
  'data/marketing/brand.json': { ino: 32 },
  'data/brand-guide.md': { ino: 33 },
  'index.html': { ino: 40 },
  src: { ino: 50 },
  'src/app.ts': { ino: 51 },
};

const mac = () => memoryDisk(ROOT, SITE, { fold: true });
const ntfs = () => memoryDisk(ROOT, SITE, { fold: true, shortNames: true });
const keepsCase = () => memoryDisk(ROOT, SITE);

describe('the disk probe, on an injected disk', () => {
  test('a long s: ſoul.md opens soul.md, and .mcp.jſon opens .mcp.json, on a disk that folds them', () => {
    const probe = new DiskProbe(ROOT, mac());
    assert.equal(probe.onDisk('ſoul.md'), 'soul.md');
    assert.equal(probe.onDisk('.mcp.jſon'), '.mcp.json');
    assert.equal(probe.onDisk('AGENTſ.md'), 'AGENTS.md');
    assert.equal(probe.onDisk('data/marketing/brand.jſon'), 'data/marketing/brand.json');
  });

  test('an 8.3 short name: CLAUDE~1/settings.json opens .claude/settings.json, CONNEC~1.MD opens connected_tools.md', () => {
    const probe = new DiskProbe(ROOT, ntfs());
    assert.equal(shortName('.claude'), 'CLAUDE~1');
    assert.equal(shortName('connected_tools.md'), 'CONNEC~1.MD');
    assert.equal(probe.onDisk('CLAUDE~1/settings.json'), '.claude/settings.json');
    assert.equal(probe.onDisk('CONNEC~1.MD'), 'connected_tools.md');
    assert.equal(probe.onDisk('data/MARKET~1/brand.json'), 'data/marketing/brand.json');
    assert.equal(probe.onDisk('claude~1/settings.json'), '.claude/settings.json', 'short names ignore case');
  });

  test('letter case A to Z: SOUL.md opens soul.md, Data/Marketing/plan.json opens data/marketing/plan.json', () => {
    const probe = new DiskProbe(ROOT, mac());
    assert.equal(probe.onDisk('SOUL.md'), 'soul.md');
    assert.equal(probe.onDisk('Data/Marketing/plan.json'), 'data/marketing/plan.json', 'the missing file keeps its own name');
    assert.equal(probe.onDisk('INDEX.HTML'), 'index.html');
  });

  test('ENOENT: a name nothing answers to is written as given, and so is everything under a missing folder', () => {
    const probe = new DiskProbe(ROOT, ntfs());
    assert.equal(probe.onDisk('fresh.md'), 'fresh.md');
    assert.equal(probe.onDisk('NewDir/Deeper/x.ts'), 'NewDir/Deeper/x.ts');
    assert.equal(probe.onDisk('src/New.ts'), 'src/New.ts');
    assert.equal(probe.onDisk('index.html/x'), 'index.html/x', 'a file in the way (ENOTDIR) is not a fold');
  });

  test('a disk that keeps case (Linux, a case-sensitive Mac volume): SOUL.md and ſoul.md are files of their own', () => {
    const probe = new DiskProbe(ROOT, keepsCase());
    assert.equal(probe.onDisk('SOUL.md'), 'SOUL.md');
    assert.equal(probe.onDisk('ſoul.md'), 'ſoul.md');
    assert.equal(probe.onDisk('CLAUDE~1/settings.json'), 'CLAUDE~1/settings.json');
  });

  test('ino 0 (some FAT, exFAT and network volumes): the disk cannot say, so the answer is UNKNOWN_ON_DISK (fail closed)', () => {
    const disk = memoryDisk(ROOT, { ...SITE, 'soul.md': { ino: 0 } }, { fold: true });
    const probe = new DiskProbe(ROOT, disk);
    assert.equal(probe.onDisk('SOUL.md'), UNKNOWN_ON_DISK);
    assert.equal(probe.onDisk('soul.md'), 'soul.md', 'the exact name needs no ino');
    assert.equal(probe.onDisk('fresh.md'), 'fresh.md', 'nor does a name nothing answers to');
  });

  test('an exact entry is taken as itself, with no lstat; each folder is read once per probe', () => {
    const disk = mac();
    const probe = new DiskProbe(ROOT, disk);
    assert.equal(probe.onDisk('soul.md'), 'soul.md');
    assert.equal(probe.onDisk('src/app.ts'), 'src/app.ts');
    assert.equal(probe.onDisk('index.html'), 'index.html');
    assert.equal(disk.calls.lstat, 0);
    assert.equal(disk.calls.readdirOf.get(''), 1);
    assert.equal(disk.calls.readdirOf.get('src'), 1);
  });

  test('two entries with the same ino (a hard link) and no exact match: UNKNOWN_ON_DISK', () => {
    const disk = memoryDisk(ROOT, { 'soul.md': { ino: 11 }, 'notes.md': { ino: 11 } }, { fold: true });
    assert.equal(new DiskProbe(ROOT, disk).onDisk('SOUL.md'), UNKNOWN_ON_DISK);
  });

  test('an entry made during the operation is found: the folder is read again once when no entry has the ino', () => {
    const disk = memoryDisk(ROOT, { 'index.html': { ino: 40 } }, { fold: true });
    const probe = new DiskProbe(ROOT, disk);
    assert.equal(probe.onDisk('index.html'), 'index.html');
    disk.add('src/app.ts', { ino: 51 });
    assert.equal(probe.onDisk('SRC/b.ts'), 'src/b.ts');
    assert.equal(disk.calls.readdirOf.get(''), 2);
  });

  test('an unreadable folder: a name nothing answers to is written as given; one something answers to is UNKNOWN_ON_DISK', () => {
    const disk = memoryDisk(ROOT, SITE, { fold: true, readdirError: { '': 'EACCES' } });
    const probe = new DiskProbe(ROOT, disk);
    assert.equal(probe.onDisk('fresh.md'), 'fresh.md');
    assert.equal(probe.onDisk('SOUL.md'), UNKNOWN_ON_DISK);
    assert.equal(probe.onDisk('soul.md'), UNKNOWN_ON_DISK, 'not even the exact name can be confirmed');
  });

  test('file ids past 2^53 (NTFS) are compared exactly, as bigint', () => {
    const big = 2n ** 60n;
    const disk = memoryDisk(ROOT, { 'soul.md': { ino: big + 1n }, 'other.md': { ino: big } }, { fold: true });
    assert.equal(new DiskProbe(ROOT, disk).onDisk('SOUL.md'), 'soul.md');
    assert.equal(Number(big + 1n), Number(big), 'as numbers these two ids would read as one');
  });

  test('an empty, . or .. segment is never placed', () => {
    const probe = new DiskProbe(ROOT, mac());
    for (const rel of ['a//b', './soul.md', '../soul.md', 'data/../soul.md', '']) assert.equal(probe.onDisk(rel), UNKNOWN_ON_DISK, rel);
  });

  test('probes read the real disk unless a test passes or swaps in another', () => {
    assert.equal(diskProbe.fs, realProbeFs);
  });
});

describe('keptPathOnDisk asks the disk, for ignored and kept names alike', () => {
  test('a name the disk opens as an ignored local file is that file: .claude/, .mcp.json, AGENTS.md', () => {
    const probe = new DiskProbe(ROOT, ntfs());
    assert.equal(keptPathOnDisk(ROOT, 'CLAUDE~1/settings.json', NONE, probe), '.claude/settings.json');
    assert.equal(keptPathOnDisk(ROOT, 'CLAUDE~1/hooks.json', NONE, probe), '.claude/hooks.json', 'anything under .claude');
  });

  test("a name the disk opens as one of Hiveku's own files, or as a file Hiveku left out of a save, is that file", () => {
    const probe = new DiskProbe(ROOT, ntfs());
    assert.equal(keptPathOnDisk(ROOT, 'CONNEC~1.MD', NONE, probe), 'connected_tools.md');
    assert.equal(keptPathOnDisk(ROOT, 'SOUL.md', NONE, probe), 'soul.md');
    assert.equal(keptPathOnDisk(ROOT, 'data/MARKET~1/plan.json', NONE, probe), 'data/marketing/plan.json');
    const leftOut = new Set(['data/brand-guide.md']);
    assert.equal(keptPathOnDisk(ROOT, 'Data/Brand-Guide.md', leftOut, probe), 'data/brand-guide.md');
    assert.equal(keptPathOnDisk(ROOT, 'Data/Brand-Guide.md', NONE, probe), null, 'not kept without the record');
  });

  test('null for a site file, a name kept by its own name, a name nothing answers to, and a path that is not plain', () => {
    const probe = new DiskProbe(ROOT, ntfs());
    assert.equal(keptPathOnDisk(ROOT, 'INDEX.html', NONE, probe), null, 'lands on a site file');
    assert.equal(keptPathOnDisk(ROOT, 'soul.md', NONE, probe), null, 'kept by name; callers refuse it themselves');
    assert.equal(keptPathOnDisk(ROOT, 'fresh.md', NONE, probe), null);
    for (const rel of ['../SOUL.md', '/SOUL.md', 'a\\SOUL.md', 'x\0', '']) assert.equal(keptPathOnDisk(ROOT, rel, NONE, probe), null, JSON.stringify(rel));
  });

  test('where the disk cannot say (ino 0), the path counts as kept: isKeptHere is true and the words say so', () => {
    const probe = new DiskProbe(ROOT, memoryDisk(ROOT, { ...SITE, 'index.html': { ino: 0 } }, { fold: true }));
    assert.equal(keptPathOnDisk(ROOT, 'Index.html', NONE, probe), UNKNOWN_ON_DISK);
    assert.equal(isKeptHere(ROOT, 'Index.html', NONE, probe), true);
    assert.match(landingWords(UNKNOWN_ON_DISK), /could not identify/);
    assert.equal(landingWords('soul.md'), 'this computer would store it as soul.md, which this folder keeps');
  });

  test('on a disk that keeps case, SOUL.md beside soul.md is a site file of its own, written as itself', () => {
    const probe = new DiskProbe(ROOT, keepsCase());
    assert.equal(keptPathOnDisk(ROOT, 'SOUL.md', NONE, probe), null);
    assert.equal(isKeptHere(ROOT, 'SOUL.md', NONE, probe), false);
  });
});

describe('look-alike names are kept even before the kept file exists (the static rule)', () => {
  test('foldName folds case and look-alike characters: ſ, the Kelvin sign, fullwidth letters, ß', () => {
    assert.equal(foldName('.mcp.jſon'), '.mcp.json');
    assert.equal(foldName('.groK'), '.grok');
    assert.equal(foldName('ＳＯＵＬ.md'), 'soul.md');
    assert.equal(foldName('Straße.md'), 'strasse.md');
    assert.equal(foldName('SOUL.md'), 'soul.md');
    assert.equal('ſ'.toLowerCase(), 'ſ', "JavaScript's lowercase alone keeps the long s");
  });

  test('a look-alike of a local file is ignored at any depth, whatever the disk does', () => {
    for (const rel of ['.mcp.jſon', 'AGENTſ.md', '.dev.varſ', '.claude/ſettings.json', 'sub/.mcp.jſon', '.groK/config.json', '.ENV.LOCAL', 'diſt/app.js']) {
      assert.equal(isIgnoredPath(rel), true, rel);
    }
  });

  test("a look-alike of one of Hiveku's own files is kept; letter case alone keeps a site file a site file", () => {
    for (const rel of ['ſoul.md', 'connected_toolſ.md', 'ＳＯＵＬ.md', '.claude/ſkills/seo/SKILL.md', 'data/ｍarketing/brand.json', './ſoul.md']) {
      assert.equal(isServerManagedLookAlike(rel), true, rel);
      assert.equal(isIgnoredPath(rel), true, rel);
    }
    for (const rel of ['SOUL.md', 'Data/Marketing/brand.json', 'Data/Marketing/ſ.json', 'src/ſoul.md', 'Straße.md', 'soul.md', 'index.html', 'data/marketing']) {
      assert.equal(isServerManagedLookAlike(rel), false, rel);
    }
    for (const rel of ['SOUL.md', 'Data/Marketing/brand.json', 'src/soul.md', 'Straße.md', 'café.md']) assert.equal(isIgnoredPath(rel), false, rel);
  });

  test("every site row of the builder's 54-row table is still a site file", () => {
    const fixture = JSON.parse(readFileSync(path.join(here, 'fixtures', 'server-managed-files.json'), 'utf8'));
    for (const row of fixture.spellings.filter((s) => !s.serverManaged)) {
      assert.equal(isServerManagedLookAlike(row.path), false, JSON.stringify(row.path));
    }
  });
});

describe("Your site's trash pass: the files a snapshot just wrote, by their names on disk", () => {
  test('Index.html extracted over a local index.html is that file; a name the disk cannot place is held by its fold', () => {
    const disk = memoryDisk(ROOT, { ...SITE, 'src/app.ts': { ino: 0 } }, { fold: true });
    const { landed, unsure } = extractedOnDisk(new DiskProbe(ROOT, disk), ['Index.html', 'fresh.md', 'SRC/App.ts']);
    assert.deepEqual([...landed].sort(), ['fresh.md', 'index.html']);
    assert.deepEqual([...unsure], ['src/app.ts']);
  });
});

// VE-A58 review B1 and M1: names Windows cannot store as written. NTFS reads `name:stream:type` (a `:` in a segment)
// as a stream of another file, and Win32 calls drop a trailing dot or space; so on Windows the disk cannot say which
// file such a name opens, and the probe answers UNKNOWN_ON_DISK there. On every platform, a path whose segments, cut
// at their first `:`, name a kept file is kept (the static rule), even before that file exists.
describe('names Windows cannot store as written (review B1, M1)', () => {
  const windows = () => new DiskProbe(ROOT, ntfs(), 'win32');

  test('on Windows, a segment with a colon, or ending in a dot or a space, answers UNKNOWN_ON_DISK, wherever it is', () => {
    const probe = windows();
    for (const rel of ['soul.md::$DATA', '.claude::$INDEX_ALLOCATION/settings.json', 'notes/a:b.md', 'soul.md:x', 'soul.md.', 'soul.md ', '.claude./settings.json', 'src/app.ts.', 'fresh dir /x.md']) {
      assert.equal(probe.onDisk(rel), UNKNOWN_ON_DISK, rel);
    }
    assert.equal(probe.onDisk('index.html'), 'index.html', 'an ordinary name is placed as before');
    assert.equal(probe.onDisk('fresh.md'), 'fresh.md');
    assert.equal(probe.onDisk('CLAUDE~1/settings.json'), '.claude/settings.json');
  });

  test('on a Mac or Linux, those names are asked of the disk as before', () => {
    for (const platform of ['darwin', 'linux']) {
      const probe = new DiskProbe(ROOT, mac(), platform);
      assert.equal(probe.onDisk('notes/a:b.md'), 'notes/a:b.md', platform);
      assert.equal(probe.onDisk('soul.md.'), 'soul.md.', platform);
      assert.equal(probe.onDisk('SOUL.md'), 'soul.md', platform);
    }
  });

  test('the platform is the one the extension runs on unless a test sets another', () => {
    assert.equal(diskProbe.platform, process.platform);
  });

  test('windowsCannotStore: on Windows, a segment with a colon or ending in a dot or a space; never on a Mac or Linux (review M4)', () => {
    for (const seg of ['a:b.md', 'soul.md::$DATA', ':x', 'soul.md.', 'soul.md ', '.claude.', 'notes ', '...']) {
      assert.equal(windowsCannotStore(seg, 'win32'), true, seg);
      assert.equal(windowsCannotStore(seg, 'darwin'), false, seg);
      assert.equal(windowsCannotStore(seg, 'linux'), false, seg);
    }
    for (const seg of ['index.html', '.claude', 'foo..bar.txt', '.env', 'a b.md', 'CLAUDE~1']) assert.equal(windowsCannotStore(seg, 'win32'), false, seg);
  });

  test('the output names a path Windows cannot store in plain words; a name the disk cannot place keeps its words (review n7)', () => {
    const was = diskProbe.platform;
    try {
      diskProbe.platform = 'win32';
      for (const rel of ['soul.md.', 'soul.md ', 'notes/a:b.md', '.claude./settings.json', 'soul.md::$DATA']) {
        assert.equal(landingWords(UNKNOWN_ON_DISK, rel), 'Windows cannot store this name as written', rel);
      }
      assert.match(landingWords(UNKNOWN_ON_DISK, 'Index.html'), /could not identify/, 'ino 0 on Windows');
      assert.match(landingWords(UNKNOWN_ON_DISK), /could not identify/, 'no path given');
      assert.equal(landingWords('soul.md', 'SOUL.md'), 'this computer would store it as soul.md, which this folder keeps');
      diskProbe.platform = 'linux';
      assert.match(landingWords(UNKNOWN_ON_DISK, 'soul.md.'), /could not identify/, 'not Windows: the disk could not say');
    } finally {
      diskProbe.platform = was;
    }
  });

  test('on Windows, keptPathOnDisk keeps such a name, kept file or not, and isKeptHere says so', () => {
    const probe = windows();
    for (const rel of ['notes/a:b.md', 'soul.md.', 'index.html ']) {
      assert.equal(keptPathOnDisk(ROOT, rel, NONE, probe), UNKNOWN_ON_DISK, rel);
      assert.equal(isKeptHere(ROOT, rel, NONE, probe), true, rel);
    }
  });

  test('beforeStreams cuts each segment at its first colon, and keeps a segment that starts with one', () => {
    assert.equal(beforeStreams('soul.md::$DATA'), 'soul.md');
    assert.equal(beforeStreams('.claude::$INDEX_ALLOCATION/settings.json'), '.claude/settings.json');
    assert.equal(beforeStreams('notes/a:b.md'), 'notes/a');
    assert.equal(beforeStreams('src/:x.md'), null);
    assert.equal(beforeStreams('index.html'), null);
  });

  test('on every platform, a path whose segments cut at the first colon name a kept file is kept, even before that file exists', () => {
    for (const rel of ['soul.md::$DATA', '.mcp.json::$DATA', 'AGENTS.md::$DATA', '.claude::$INDEX_ALLOCATION/settings.json', '.claude/settings.json:x', 'connected_tools.md:x', 'data/marketing::$INDEX_ALLOCATION/brand.json', '.env.local:x', 'sub/.mcp.json::$DATA']) {
      assert.equal(isIgnoredPath(rel), true, rel);
    }
    const leftOut = new Set(['data/brand-guide.md']);
    assert.equal(isKeptPath('data/brand-guide.md::$DATA', leftOut), true, 'a file Hiveku left out of a save, by its stream name');
    assert.equal(isKeptPath('data/brand-guide.md::$DATA', NONE), false);
    for (const rel of ['notes/a:b.md', 'app/[slug]/page:old.tsx', 'src/soul.md:old.md', 'src/:x.md']) {
      assert.equal(isIgnoredPath(rel), false, rel);
      assert.equal(isKeptPath(rel, NONE), false, rel);
    }
  });
});
