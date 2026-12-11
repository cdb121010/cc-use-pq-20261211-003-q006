
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { cli } from './support.mjs';

const scenarios = {
    current: ['candidate','full','qualified'],
    old: ['legacy','full','incompatible'],
    legacy: ['legacy','legacy','qualified'],
    drift: ['drift','full','rejected'],
    partial: ['candidate','quiet','insufficient'],
    laggard: ['laggard','full','qualified'],
};

function must(...argv) {
    const call = cli(...argv);
    assert.equal(call.code, 0, JSON.stringify(call.error));
    return call.result;
}

async function observe(dir, label) {
    const [candidate, plan, expect] = scenarios[label];
    const started = performance.now();
    const data = must('run', candidate, '--store', dir, '--plan', 'fixtures/' + plan + '.json');
    const timeMs = Math.ceil(performance.now() - started);
    assert.equal(data.verdict, expect);
    assert.ok(timeMs < 2500, '单次 CLI 超过验收时限');
    const checked = must('verify', data.id, '--store', dir);
    const sample = plan === 'legacy' ? ['morning', 'HEAT_1.0'] :
        plan === 'quiet' ? ['morning', 'default'] : ['boost', 'default'];
    const code = must('code', data.id, '--store', dir, '--scenario', sample[0], '--request', sample[1]);
    const receiptBytes = (await stat(join(dir, 'handoff-1', data.id + '.json'))).size;
    assert.ok(receiptBytes < 32 * 1024, '单次验收回执超过 32 KiB');
    assert.equal(checked.verified, true);
    assert.equal(checked.verdict, expect);
    const summary = {
        choice: label, id: data.id, verdict: data.verdict, sha256: data.image,
        first: data.failures[0] ?? null, missing: data.missingEvidence.length,
        qualifiedCalls: data.acceptedCalls, denials: data.controlledDenials,
        actual: code.row.output?.reading ?? null, expected: code.row.expected.reading,
        version: code.row.resolved, offset: code.program?.fileOffset ?? null,
        receiptBytes, timeMs,
    };
    console.log('OBSERVED ' + JSON.stringify(summary));
    return data;
}

const directory = await mkdtemp(join(tmpdir(), 'heat-accept-'));
try {
    const selected = process.argv[2];
    if (selected === 'station') {
        const started = performance.now();
        const station = must('station', 'fixtures/station/mixed.json', '--store', directory);
        const wallMs = Math.ceil(performance.now() - started);
        assert.equal(station.budget.concurrency, 2);
        assert.equal(station.budget.highWater, 2);
        assert.equal(station.budget.highWaterReached, true);
        assert.ok(wallMs <= 2200, '八项工作两秒预算须在含余量内办完');
        assert.ok(station.budget.readoutMs < 400, '截止到读出最终清单不得超过 400 毫秒');
        assert.deepEqual(station.counts, { completed: 5, 'started-timeout': 2, 'not-started': 1 });
        const stateOf = (id) => station.jobs.find((job) => job.id === id);
        assert.equal(stateOf('slow-quiet').state, 'not-started');
        assert.equal(stateOf('slow-quiet').attempts, 0);
        assert.equal(stateOf('slow-full-a').state, 'started-timeout');
        assert.equal(stateOf('slow-full-a').receiptId, null);
        assert.equal(stateOf('drift-full').verdict, 'rejected');
        const readback = must('list', '--store', directory, '--limit', '20');
        assert.equal(readback.items.filter((item) => item.valid).length, 5);
        const driftId = stateOf('drift-full').receiptId;
        assert.equal(must('verify', driftId, '--store', directory).verdict, 'rejected');
        const widened = must('resume', 'fixtures/station/mixed.json', '--store', directory, '--deadline', '5000');
        assert.equal(widened.resumed.adopted.length, 5);
        assert.deepEqual([...widened.resumed.pending].sort(),
            ['slow-full-a', 'slow-full-b', 'slow-quiet']);
        let finalReport = widened;
        for (let round = 0; round < 4 && finalReport.resumed.pending.length > 0; round += 1) {
            finalReport = must('resume', 'fixtures/station/mixed.json', '--store', directory, '--deadline', '5000');
        }
        assert.deepEqual(finalReport.resumed.pending, []);
        const idOf = (id) => finalReport.jobs.find((job) => job.id === id).receiptId;
        const stable = must('admit', idOf('stable-full'), idOf('slow-full-a'), '--store', directory);
        assert.equal(stable.fullyAdmitted, true);
        const rejected = must('admit', idOf('stable-full'), idOf('drift-full'), '--store', directory);
        assert.equal(rejected.fullyAdmitted, false);
        console.log('OBSERVED ' + JSON.stringify({
            choice: 'station', highWater: station.budget.highWater,
            counts: station.counts, readoutMs: station.budget.readoutMs, wallMs,
            adopted: widened.resumed.adopted.length, admitted: stable.fullyAdmitted,
        }));
    } else if (selected && Object.hasOwn(scenarios, selected)) await observe(directory, selected);
    else {
        assert.ok(selected === undefined || selected === 'handoff' || selected === 'edge'
            || selected === 'station', '未知场景');
        if (selected === 'edge') {
            const current = await observe(directory, 'current');
            const normal = must('code', current.id, '--store', directory, '--scenario', 'edge', '--request', 'default');
            const refused = must('code', current.id, '--store', directory, '--scenario', 'over', '--request', 'default');
            assert.equal(normal.row.status, 'qualified');
            assert.equal(refused.row.status, 'expected-denial');
            assert.equal(refused.row.output.reading, -991);
            console.log('OBSERVED ' + JSON.stringify({ choice: 'edge',
                allowed: normal.row.output.reading, denied: refused.row.output.status,
                stored: refused.row.output.reading, site: refused.program.fileOffset }));
        } else {
            const current = await observe(directory, 'current');
            const legacy = await observe(directory, 'old');
            const changed = await observe(directory, 'drift');
            await observe(directory, 'legacy');
            const uncertain = await observe(directory, 'partial');
            const plan = must('coverage', uncertain.id, '--store', directory);
            assert.equal(plan.state, 'rerun-proposal');
            assert.equal(plan.newScenarios.length, 3);
            const sameScope = must('matrix', 'candidate', 'legacy', 'drift',
                '--plan', 'fixtures/full.json', '--store', directory);
            assert.deepEqual(sameScope.qualified, ['candidate']);
            const delta = must('locate', current.id, changed.id, '--store', directory);
            assert.equal(delta.inspection.key, 'boost/default');
            assert.equal(delta.inspection.code.sameBody, false);
            const missing = must('locate', current.id, legacy.id, '--store', directory);
            assert.deepEqual(missing.inspection.code.missing, ['right']);
            const bundle = join(directory, 'handoff.json');
            const packed = must('export', current.id, changed.id, '--store', directory, '--packet', bundle);
            const newDirectory = join(directory, 'copy');
            const imported = must('import', '--store', newDirectory, '--packet', bundle);
            assert.equal(packed.id, imported.id);
            assert.equal(must('verify', changed.id, '--store', newDirectory).verdict, 'rejected');
            assert.equal(must('replay', current.id, '--store', newDirectory).exact, true);
            const normal = must('code', current.id, '--store', directory, '--scenario', 'edge', '--request', 'default');
            const denied = must('code', current.id, '--store', directory, '--scenario', 'over', '--request', 'default');
            assert.equal(normal.row.status, 'qualified');
            assert.equal(denied.row.status, 'expected-denial');
            assert.equal(denied.row.output.reading, -991);
            console.log('OBSERVED ' + JSON.stringify({ choice: 'edge',
                allowed: normal.row.output.reading, denied: denied.row.output.status,
                stored: denied.row.output.reading, site: denied.program.fileOffset }));
            console.log('OBSERVED ' + JSON.stringify({ choice: 'handoff',
                changed: delta.inspection.key, denied: missing.inspection.code.missing,
                thresholdCases: plan.newScenarios.length, imported: imported.registered.length, bytes: packed.bytes }));
        }
    }
} finally {
    await rm(directory, { recursive: true, force: true });
}


