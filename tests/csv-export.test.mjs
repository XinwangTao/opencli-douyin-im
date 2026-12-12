// CSV export (tools/archive.mjs): RFC4180 escaping + the UTF-8 BOM.
//
// The BOM is not cosmetic: without it Excel decodes the file as local ANSI and every
// Chinese comment turns into mojibake. That is the bug these tests lock down.
//
// tools/archive.mjs is a CLI entrypoint with no exports (see tests/_helpers.mjs), so
// the pure helpers are loaded from a verbatim copy with only the entrypoint line
// removed. The last test runs the real CLI as a subprocess and checks the bytes it
// actually writes to stdout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { loadToolModule, repoPath, REPO_ROOT } from './_helpers.mjs';

const tool = await loadToolModule('../tools/archive.mjs', [
    'CSV_BOM',
    'CSV_EOL',
    'QUERY_FIELDS',
    'csvField',
    'renderCsv',
]);

// The column order is an external contract (Excel users key on these headers).
const EXPECTED_HEADER = 'cid,aweme_id,video_title,user,text,time,likes,replies,ip,pinned,author_digged,archived_at';

test('csvField: plain fields are emitted untouched (no gratuitous quoting)', () => {
    assert.equal(tool.csvField('plain'), 'plain');
    assert.equal(tool.csvField(''), '');
    assert.equal(tool.csvField(0), '0');
    assert.equal(tool.csvField(false), 'false');
    assert.equal(tool.csvField(12345), '12345');
    // Full-width characters and a single-quote need no escaping.
    assert.equal(tool.csvField('中文，含全角逗号'), '中文，含全角逗号');
    assert.equal(tool.csvField("it's fine"), "it's fine");
});

test('csvField: null and undefined become an empty field', () => {
    assert.equal(tool.csvField(null), '');
    assert.equal(tool.csvField(undefined), '');
});

test('csvField: comma, double quote, LF and CR are escaped per RFC4180', () => {
    assert.equal(tool.csvField('a,b'), '"a,b"');
    assert.equal(tool.csvField('he said "hi"'), '"he said ""hi"""');
    assert.equal(tool.csvField('l1\nl2'), '"l1\nl2"');
    assert.equal(tool.csvField('l1\r\nl2'), '"l1\r\nl2"');
    // A quote alone forces quoting, and is doubled.
    assert.equal(tool.csvField('"'), '""""');
    // Data, not display: leading/trailing spaces are preserved verbatim.
    assert.equal(tool.csvField('  padded  '), '  padded  ');
});

test('renderCsv: output starts with exactly one UTF-8 BOM', () => {
    const out = tool.renderCsv([]);
    assert.equal(out[0], '\uFEFF', 'missing BOM -> Excel mojibake for Chinese text');
    assert.equal(tool.CSV_BOM, '\uFEFF');
    assert.equal(out.split('\uFEFF').length, 2, 'the BOM must appear exactly once');
});

test('renderCsv: header order is the documented contract, even for an empty result', () => {
    assert.equal(tool.QUERY_FIELDS.join(','), EXPECTED_HEADER);
    const out = tool.renderCsv([]);
    assert.equal(out, `\uFEFF${EXPECTED_HEADER}${tool.CSV_EOL}`);
});

test('renderCsv: rows use CRLF and quote only the fields that need it', () => {
    const record = {
        cid: '7718348444126069561',
        aweme_id: '7717139893512926629',
        video_title: 'title, with a comma',
        user: 'user "quoted"',
        text: 'line1\nline2',
        time: '2026-12-12 20:10',
        likes: 3,
        replies: 1,
        ip: '',
        pinned: false,
        author_digged: false,
        archived_at: '2026-12-12T20:10:00+08:00',
    };
    const out = tool.renderCsv([record]);
    const body = out.slice('\uFEFF'.length);
    assert.equal(tool.CSV_EOL, '\r\n');
    assert.ok(body.endsWith('\r\n'), 'the file must end with one CRLF');
    assert.ok(body.includes('7718348444126069561,7717139893512926629,"title, with a comma","user ""quoted""","line1\nline2",2026-12-12 20:10,3,1,,false,false,2026-12-12T20:10:00+08:00'));
    // Two physical CRLF-separated rows (header + data); the embedded LF lives inside
    // the quoted field and must not be counted as a record separator.
    assert.equal(body.split('\r\n').length, 3);
});

test('node tools/archive.mjs query --export csv writes a BOM-prefixed CSV to stdout', () => {
    const result = spawnSync(
        process.execPath,
        [repoPath('tools', 'archive.mjs'), 'query', '--export', 'csv', '--limit', '1'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, `archive query failed: ${result.stderr}`);
    assert.equal(result.stdout[0], '\uFEFF', 'the real CLI must emit the BOM as its first character');
    const lines = result.stdout.slice(1).split('\r\n');
    assert.equal(lines[0], EXPECTED_HEADER);
    assert.equal(result.stdout.at(-2) + result.stdout.at(-1), '\r\n');
});
