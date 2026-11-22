import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { URL, fileURLToPath } from 'node:url';

// FileFlows rewrites each `Variables.KEY` in the script text to `Variables['KEY']` for every
// variable that exists when the script starts. A key that is a prefix of a longer dot name
// breaks that name: `Variables.applied_denoise_qsv` becomes `Variables['applied_denoise']_qsv`.
const root = fileURLToPath(new URL('../Scripts/', import.meta.url));
const builtIns = ['FFmpeg', 'ffmpeg', 'file', 'folder', 'vi', 'ext'];

function scripts(dir = root) {
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return scripts(path);
        return name.endsWith('.js') ? [path] : [];
    });
}

const sources = new Map(scripts().map((path) => [path, readFileSync(path, 'utf8')]));
const dotNames = (code) => [...code.matchAll(/\bVariables\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
const bracketNames = (code) => [...code.matchAll(/\bVariables\[\s*['"]([A-Za-z_$][\w$]*)['"]\s*\]/g)].map((m) => m[1]);
const keys = new Set(builtIns);
for (const code of sources.values()) {
    for (const name of dotNames(code).concat(bracketNames(code))) keys.add(name);
}

test('no dot-access variable name starts with another variable name', () => {
    const problems = [];
    for (const [path, code] of sources) {
        for (const name of new Set(dotNames(code))) {
            for (const key of keys) {
                if (key !== name && name.startsWith(key) && /[\w$]/.test(name[key.length])) {
                    problems.push(
                        `${path.slice(root.length)}: Variables.${name} (prefix ${key}), use Variables['${name}']`
                    );
                }
            }
        }
    }
    assert.deepEqual(problems, []);
});

test('scripts still parse after the FileFlows variable rewrite', () => {
    // Shorter keys first: the worst case for partial matches.
    const ordered = [...keys].sort((a, b) => a.length - b.length);
    for (const [path, code] of sources) {
        let rewritten = code.replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
        for (const key of ordered) rewritten = rewritten.split('Variables.' + key).join(`Variables['${key}']`);
        assert.doesNotThrow(() => new vm.Script(`(function () {\n${rewritten}\n})`), path.slice(root.length));
    }
});
