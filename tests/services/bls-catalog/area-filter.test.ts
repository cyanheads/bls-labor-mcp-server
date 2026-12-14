/**
 * @fileoverview Tests for the catalog search `area` grammar: the form an area
 * value takes, the states a decoded area name lies in, the cross-survey area
 * key, the code index, and resolution. Area names are real decoded names from
 * the 2026-11-01 LABSTAT files; `BlsCatalogService.search` wires this into the
 * SQL candidate query and the rescore gate (tested there).
 * @module tests/services/bls-catalog/area-filter.test
 */

import { describe, expect, it } from 'vitest';
import {
  AREA_CODE_SOURCES,
  areaForm,
  areaKey,
  areaWords,
  closestAreaNames,
  indexAreaNames,
  indexAreas,
  resolveArea,
  statesOf,
} from '@/services/bls-catalog/area-filter.js';
import {
  expectLinearCpuTime,
  LINE_BREAK_SHAPES,
  type TextShape,
} from '../../fixtures/linear-time.js';

describe('areaForm (#110)', () => {
  it.each([
    ['TX', 'TX'],
    ['tx', 'TX'],
    ['Wa', 'WA'],
    ['dc', 'DC'],
    ['pr', 'PR'],
    ['48', 'TX'],
    ['06', 'CA'],
    ['11', 'DC'],
    ['72', 'PR'],
  ])('reads %j as the state %s', (area, usps) => {
    const form = areaForm(area);
    expect(form.kind).toBe('state');
    expect(form.kind === 'state' && form.state?.usps).toBe(usps);
  });

  it.each(['99', '00', '03', '52'])('reads %j as a state FIPS code that names no state', (area) => {
    expect(areaForm(area)).toEqual({ kind: 'state', state: undefined });
  });

  it.each(['500', '0000', '0100', '42660', '53033', '5363000', '000'])(
    'reads %j as an area code',
    (area) => {
      expect(areaForm(area)).toEqual({ kind: 'code', code: area });
    },
  );

  it.each(['0', '9', '123456', '12345678', '1'.repeat(40)])(
    'reads all-digit %j as a fragment',
    (area) => {
      expect(areaForm(area)).toEqual({ kind: 'fragment' });
    },
  );

  it.each(['ZZ', 'US', 'us', 'ST48', 'S49D', 'Texas', 'a', '4８', '4 8', '4-8', ' 48', 'tx '])(
    'reads %j as text',
    (area) => {
      expect(areaForm(area)).toEqual({ kind: 'text' });
    },
  );

  it.each<TextShape>([
    ['a long run of digits', (n) => '1'.repeat(n)],
    ['a long run of digits then a letter', (n) => `${'1'.repeat(n)}a`],
    ['a long run of letters', (n) => 'a'.repeat(n)],
    ['a long run of a letter then digits', (n) => `a${'1'.repeat(n)}`],
    ...LINE_BREAK_SHAPES,
  ])(
    'runs in linear time on %s',
    (label, text) => {
      expectLinearCpuTime(areaForm, text, label, 5);
    },
    0,
  );
});

describe('statesOf (#110)', () => {
  it.each([
    ['Texas', ['TX']],
    ['District of Columbia', ['DC']],
    ['West Virginia', ['WV']],
    ['Virginia', ['VA']],
    ['Arkansas', ['AR']],
    ['Kansas', ['KS']],
    ['Urban Alaska', ['AK']],
    ['Balance of California, state less Los Angeles-Long Beach-Glendale MD', ['CA']],
    ['Texas County, MO', ['MO']],
    ['Anderson County, TX', ['TX']],
    ['Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area', ['WA']],
    ['Seattle-Tacoma-Bellevue WA', ['WA']],
    ['Seattle-Tacoma, WA CSA', ['WA']],
    ['Washington, DC-MD-VA', ['DC', 'MD', 'VA']],
    ['Kansas City, MO-KS', ['MO', 'KS']],
    ['Wilmington, DE-MD-NJ Metropolitan Division', ['DE', 'MD', 'NJ']],
    ['Wilmington, DE-MD-NJ Metropolitan Division, DE part', ['DE']],
    ['Allentown-Bethlehem-Easton, PA-NJ Metropolitan Statistical Area, NJ part', ['NJ']],
    ['Abilene city, Jones County part, TX', ['TX']],
    ['Gunnison-Hinsdale, CO LMA', ['CO']],
    ['Total US', []],
    ['U.S. city average', []],
    ['Northeast', []],
    ['Midwest - Size Class D', []],
    ['West region', []],
    ['United States (National)', []],
  ])('places %j in %j', (area, states) => {
    expect(statesOf(area)).toEqual(states);
  });
});

describe('areaKey (#110)', () => {
  it.each([
    ['Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area', 'seattle tacoma bellevue wa'],
    ['Seattle-Tacoma-Bellevue WA', 'seattle tacoma bellevue wa'],
    ['Seattle-Tacoma-Bellevue, WA', 'seattle tacoma bellevue wa'],
    ['Seattle-Tacoma, WA Combined Statistical Area', 'seattle tacoma wa'],
    ['Seattle-Tacoma, WA CSA', 'seattle tacoma wa'],
    [
      'Minneapolis-St. Paul-Bloomington, MN-WI Metropolitan Statistical Area',
      'minneapolis st paul bloomington mn wi',
    ],
    ['Minneapolis-St.Paul-Bloomington, MN-WI', 'minneapolis st paul bloomington mn wi'],
    ['Aberdeen, SD Micropolitan Statistical Area', 'aberdeen sd'],
    ['Pacific division', 'pacific'],
    ['Pacific census division', 'pacific'],
    ['Northeast region', 'northeast'],
    ['Northeast census region', 'northeast'],
    ['Northeast', 'northeast'],
    [
      'Atlanta-Sandy Springs-Roswell, GA Metropolitan Division',
      'atlanta sandy springs roswell ga metropolitan division',
    ],
    ['King County, WA', 'king county wa'],
  ])('keys %j as %j', (name, key) => {
    expect(areaKey(name)).toBe(key);
  });
});

describe('indexAreas and resolveArea (#110)', () => {
  const AREAS = [
    'Texas',
    'Anderson County, TX',
    'Texas County, MO',
    'Washington',
    'Seattle city, WA',
    'Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area',
    'Seattle-Tacoma-Bellevue WA',
    'Seattle-Tacoma-Bellevue, WA',
    'Seattle-Bellevue-Kent, WA Metropolitan Division',
    'Madison town, ME',
    'Northeast',
    'Northeast region',
    'U.S. city average',
    'Total US',
  ];
  // As BlsCatalogService reads them through AREA_CODE_SOURCES.
  const CODED = [
    { code: '42660', area: 'Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area' },
    { code: '42644', area: 'Seattle-Bellevue-Kent, WA Metropolitan Division' },
    { code: '5363000', area: 'Seattle city, WA' },
    { code: '2342660', area: 'Madison town, ME' },
    { code: '0100', area: 'Northeast' },
    { code: '0000', area: 'U.S. city average' },
    { code: 'S49D', area: 'Seattle-Tacoma-Bellevue WA' },
  ];
  const index = indexAreas(AREAS, CODED);
  const areasOf = (area: string) =>
    [...(resolveArea(area, index)?.areas ?? ['(substring)'])].sort();

  it('expands a code to every decoded name sharing its area key', () => {
    expect(areasOf('42660')).toEqual([
      'Seattle-Tacoma-Bellevue WA',
      'Seattle-Tacoma-Bellevue, WA',
      'Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area',
    ]);
    expect(areasOf('42644')).toEqual(['Seattle-Bellevue-Kent, WA Metropolitan Division']);
    expect(areasOf('0100')).toEqual(['Northeast', 'Northeast region']);
    expect(areasOf('5363000')).toEqual(['Seattle city, WA']);
  });

  it('resolves a state to the areas in it, with its name for titles', () => {
    expect(resolveArea('tx', index)).toEqual({
      areas: new Set(['Texas', 'Anderson County, TX']),
      state: 'texas',
    });
    expect(areasOf('53')).toEqual([
      'Seattle city, WA',
      'Seattle-Bellevue-Kent, WA Metropolitan Division',
      'Seattle-Tacoma-Bellevue WA',
      'Seattle-Tacoma-Bellevue, WA',
      'Seattle-Tacoma-Bellevue, WA Metropolitan Statistical Area',
      'Washington',
    ]);
  });

  it('resolves a well-formed code or state naming no indexed area to no areas', () => {
    for (const area of ['99', '12345', '999', '9999', '1234567']) {
      expect(resolveArea(area, index)).toEqual({ areas: new Set() });
    }
    // A state in the table but absent from the index keeps its title match.
    expect(resolveArea('vt', index)).toEqual({ areas: new Set(), state: 'vermont' });
  });

  it('leaves a letter-bearing CPI code, any text, and an all-digit fragment as substrings', () => {
    for (const area of ['s49d', 'seattle', 'st48', '9', '123456']) {
      expect(resolveArea(area, index)).toBeUndefined();
    }
  });

  it('reads every code at a length the grammar recognizes', () => {
    const lengths = new Set(AREA_CODE_SOURCES.map((s) => s.length));
    for (const length of lengths) {
      expect(areaForm('1'.repeat(length)).kind, `length ${length}`).toBe('code');
    }
  });
});

describe('areaWords (#141)', () => {
  it.each([
    ['Washington D.C.', ['washington', 'dc']],
    ['St. Louis', ['st', 'louis']],
    ['Seattle-Tacoma-Bellevue, WA', ['seattle', 'tacoma', 'bellevue', 'wa']],
    ['New York new YORK', ['new', 'york']],
    ['Coeur d’Alene', ['coeur', 'd', 'alene']],
    ['Mayagüez', ['mayagüez']],
    ['%_%', []],
    ['', []],
  ])('reads %j as %j', (text, words) => {
    expect(areaWords(text)).toEqual(words);
  });

  it.each<TextShape>([
    ['one long word', (n) => 'a'.repeat(n)],
    ['dotted initials', (n) => 'a.'.repeat(Math.ceil(n / 2)).slice(0, n)],
    ['punctuation only', (n) => '%_'.repeat(Math.ceil(n / 2)).slice(0, n)],
    ...LINE_BREAK_SHAPES,
  ])(
    'runs in linear time on %s',
    (label, text) => {
      expectLinearCpuTime(areaWords, text, label, 50);
    },
    0,
  );
});

describe('indexAreaNames and closestAreaNames (#141)', () => {
  /** Decoded area names from the 2026 LABSTAT files, near misses of each other included. */
  const NAMES = [
    'Texas',
    'Texas County, MO',
    'Bixby city, Tulsa County part, OK',
    'Tucson, AZ',
    'Ruston, LA Micropolitan Statistical Area',
    'Phoenix city, AZ',
    'Phenix City city, AL',
    'Phoenix-Mesa-Chandler, AZ Metropolitan Statistical Area',
    'Kansas City city, KS',
    'Kansas City city, MO',
    'Kansas City, MO-KS',
    'Agoura Hills city, CA',
    'All States',
    'Alamance County, NC',
    'Ada County, ID',
    'Mayaguez, PR',
    'U.S. city average',
    'Pittsburgh, PA',
    'Pittsburg County, OK',
    'Seattle city, WA',
    'Washington',
    'Washington city, DC',
    'Washington, DC-MD-VA',
    'New York',
    'New York city, NY',
    'Columbia city, SC',
    'Columbia, MO',
    'Columbus, OH',
    'Columbus city, OH',
    'Philadelphia County/city, PA',
    'Cincinnati, OH-KY-IN Metropolitan Statistical Area, KY part',
  ];
  const index = indexAreaNames(NAMES);
  const closest = (area: string, names = index) => closestAreaNames(areaWords(area), names);

  it('records the most words any name holds, repeats counted', () => {
    expect(index.maxWords).toBe(9);
    expect(indexAreaNames([]).maxWords).toBe(0);
  });

  it('prefers a complete match even when a word also serves as a qualifier or state', () => {
    const names = indexAreaNames([
      'Magna metro township, UT',
      'Magna, UT',
      'Seattle city, WA',
      'Balance of Washington, state less Seattle-Tacoma-Bellevue MSA',
    ]);
    expect(closest('Magna metro', names)).toEqual(['Magna metro township, UT']);
    expect(closest('Seattle Washington', names)).toEqual([
      'Balance of Washington, state less Seattle-Tacoma-Bellevue MSA',
    ]);
  });

  it.each([
    ['Texsa', ['Texas', 'Texas County, MO']],
    ['Tuscon', ['Tucson, AZ']],
    [
      'Pheonix',
      [
        'Phoenix city, AZ',
        'Phenix City city, AL',
        'Phoenix-Mesa-Chandler, AZ Metropolitan Statistical Area',
      ],
    ],
    ['Kanas City', ['Kansas City city, KS', 'Kansas City city, MO', 'Kansas City, MO-KS']],
    ['Columbis', ['Columbia, MO', 'Columbus, OH', 'Columbia city, SC', 'Columbus city, OH']],
    ['New Yrok', ['New York', 'New York city, NY']],
    ['Washington D.C.', ['Washington city, DC', 'Washington, DC-MD-VA']],
    ['Seattl WA', ['Seattle city, WA']],
    ['Seattle metro', ['Seattle city, WA']],
    ['Seattl hinterlands', ['Seattle city, WA']],
    ['Phoenix metropolitan', ['Phoenix-Mesa-Chandler, AZ Metropolitan Statistical Area']],
    ['Pittsbrug metro', ['Pittsburg County, OK', 'Pittsburgh, PA']],
    ['Mayagüez', ['Mayaguez, PR']],
    ['US city average', ['U.S. city average']],
    // One edit from `pittsburg`, two from `pittsburgh`.
    ['Pittsbrug', ['Pittsburg County, OK', 'Pittsburgh, PA']],
  ])('lists %j as %j', (area, names) => {
    expect(closest(area)).toEqual(names);
  });

  it.each([
    ['NYC', 'a word under 4 characters must match exactly'],
    ['Philly', 'two edits of a 6-character word'],
    ['Seatel', 'two edits of a 6-character word'],
    ['Seattle Phoenix', 'two known places with no shared name'],
    ['Seattle Pheonix metro', 'a known place within its edit allowance'],
    ['Seattle, Georgia', 'a conflicting state even when absent from the index'],
    ['Seattle GA', 'a conflicting state code even when absent from the index'],
    ['zzz city', 'only an area type remains'],
    ['zzz county', 'only a county label remains'],
    ['zzz WA', 'only a postal code remains'],
    ['zzz Washington', 'only a state remains'],
    ['zzz statistical area', 'only a suffix remains'],
    ['%_%', 'no words'],
  ])('lists nothing for %j: %s', (area) => {
    expect(closest(area)).toEqual([]);
  });

  describe('edit allowance by word length', () => {
    const names = indexAreaNames(['Abc Town', 'Abcd Town', 'Abcdefg Town', 'Abcdefgh Town']);

    it.each([
      ['abc', ['Abc Town']],
      ['abd', []],
      // One substitution from `abcd`, one deletion from `abc`.
      ['abce', ['Abc Town', 'Abcd Town']],
      ['bacd', ['Abcd Town']],
      ['abef', []],
      ['abcdefx', ['Abcdefg Town']],
      ['abcdexx', []],
      ['abcdefgx', ['Abcdefg Town', 'Abcdefgh Town']],
      ['abcdefxx', ['Abcdefg Town', 'Abcdefgh Town']],
      ['abcdexxx', []],
    ])('%j → %j', (area, expected) => {
      expect(closest(area, names)).toEqual(expected);
    });
  });

  it('requires the longest trailing state and honors a multi-state area’s part (#148)', () => {
    const names = indexAreaNames([
      'Charleston city, WV',
      'Charleston city, SC',
      'Cincinnati, OH-KY-IN Metropolitan Statistical Area',
      'Cincinnati, OH-KY-IN Metropolitan Statistical Area, KY part',
    ]);
    expect(closest('Charleston West Virginia', names)).toEqual(['Charleston city, WV']);
    expect(closest('Charleston, Virginia', names)).toEqual([]);
    expect(closest('Cincinatti metro Ohio', names)).toEqual([
      'Cincinnati, OH-KY-IN Metropolitan Statistical Area',
    ]);
  });

  it('orders by summed distance, then fewer words, then name, and lists at most five', () => {
    const names = indexAreaNames([
      'Alphx Bets',
      'Alphx Beta',
      'Alpha Beta Zeta',
      'Alpha Bets',
      'Alpha Beta Gamma',
      'Alpha Beta',
    ]);
    expect(closest('alpha beta', names)).toEqual([
      'Alpha Beta',
      'Alpha Beta Gamma',
      'Alpha Beta Zeta',
      'Alpha Bets',
      'Alphx Beta',
    ]);
    expect(closestAreaNames(areaWords('alpha beta'), names, 6).at(-1)).toBe('Alphx Bets');
    // Each word takes its nearest word of the name; a repeated word counts once.
    expect(closest('beta alpha alpha', names)).toEqual(closest('alpha beta', names));
  });
});
