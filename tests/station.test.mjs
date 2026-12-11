
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Ledger } from '../src/archive/receipts.mjs';
import { readWorklist, normalizeWorklist } from '../src/station/worklist.mjs';
import { runStation, resumeStation } from '../src/station/station.mjs';
import { admitJobs, admission } from '../src/station/admission.mjs';
import { captureRun } from '../src/probe/session.mjs';
import { attest } from '../src/archive/contract.mjs';
import { full, oldOnly, folder } from './support.mjs';

const mixedFile = new URL('../fixtures/station/mixed.json', import.meta.url);

function byId(report, id) {
    return report.jobs.find((job) => job.id === id);
}

async function receipt(ledger, job) {
    return (await ledger.read(job.receiptId)).receipt;
}

test('混合办理区分已完成、启动后超时和从未启动，并监测并发高水', async (t) => {
    const ledger = new Ledger(await folder(t));
    const report = await runStation(ledger, mixedFile.pathname);
    assert.equal(report.worklist.concurrency, 2);
    assert.equal(report.budget.deadlineMs, 2000);
    assert.equal(report.budget.highWater, 2);
    assert.equal(report.budget.highWaterReached, true);
    assert.ok(report.budget.elapsedMs <= 2100, '总时间预算两秒，含调度余量');
    assert.ok(report.budget.readoutMs < 400, '截止到读出最终清单须在 400 毫秒内');
    assert.deepEqual(report.counts, { completed: 5, 'started-timeout': 2, 'not-started': 1 });
    const timed = byId(report, 'slow-full-a');
    assert.equal(timed.state, 'started-timeout');
    assert.equal(timed.receiptId, null);
    assert.equal(timed.attempts, 1);
    const untouched = byId(report, 'slow-quiet');
    assert.equal(untouched.state, 'not-started');
    assert.equal(untouched.attempts, 0);
    assert.equal(untouched.durationMs, 0);
    assert.equal(untouched.receiptId, null);
    const verdicts = new Map(report.jobs.filter((job) => job.state === 'completed')
        .map((job) => [job.id, job.verdict]));
    assert.deepEqual([...verdicts.values()].sort(),
        ['incompatible', 'insufficient', 'qualified', 'qualified', 'rejected']);
    assert.deepEqual([...report.incomplete].map((item) => item.id).sort(),
        ['slow-full-a', 'slow-full-b', 'slow-quiet']);
});

test('从未运行的工作项不会被写成接口不合格，只挂在 incomplete 中', async (t) => {
    const ledger = new Ledger(await folder(t));
    const report = await runStation(ledger, mixedFile.pathname);
    for (const job of report.jobs) {
        if (job.state !== 'completed') {
            assert.equal(job.verdict, null);
            assert.equal(job.receiptId, null);
        }
    }
    const held = await admitJobs(ledger, report, 'stable-full', 'slow-quiet');
    assert.equal(held.fullyAdmitted, false);
    assert.deepEqual(held.held, [{ id: 'slow-quiet', state: 'not-started' }]);
    assert.equal(held.comparison, null);
    const timed = await admitJobs(ledger, report, 'stable-full', 'slow-full-a');
    assert.equal(timed.fullyAdmitted, false);
    assert.deepEqual(timed.held.map((item) => item.state), ['started-timeout']);
});

test('完成即归档：慢探针运行期间可回查已确证的独立偏差', async (t) => {
    const ledger = new Ledger(await folder(t));
    const seen = [];
    const report = await runStation(ledger, mixedFile.pathname, {
        observe: (item) => seen.push([item.id, item.state, item.receiptId]),
    });
    const drift = byId(report, 'drift-full');
    assert.equal(drift.state, 'completed');
    const settled = seen.findIndex(([id]) => id === 'drift-full');
    assert.ok(settled >= 0 && settled < seen.length - 1, '偏差结论先于慢项截止落档');
    const stored = await ledger.read(drift.receiptId);
    assert.equal(stored.receipt.decision.verdict, 'rejected');
    const boost = stored.receipt.decision.rows.find((row) =>
        row.scenario === 'boost' && row.request === 'default');
    assert.equal(boost.output.reading, 4474);
    const archived = await readdir(ledger.receipts);
    assert.equal(archived.length, 5);
    assert.ok(archived.includes(drift.receiptId + '.json'));
});

test('续办只核验未办范围，新尝试不能覆盖已经出具的源档和回执', async (t) => {
    const directory = await folder(t);
    const ledger = new Ledger(directory);
    const first = await runStation(ledger, mixedFile.pathname);
    const beforeReceipts = await readdir(ledger.receipts);
    const beforeObjects = await readdir(ledger.objects);
    const driftId = byId(first, 'drift-full').receiptId;
    const driftBytesBefore = await readFile(join(ledger.receipts, driftId + '.json'), 'utf8');
    const resumed = await resumeStation(ledger, mixedFile.pathname, { deadlineMs: 5000 });
    assert.equal(resumed.resumed.adopted.length, 5);
    assert.deepEqual(resumed.resumed.pending.sort(), ['slow-full-a', 'slow-full-b', 'slow-quiet']);
    for (const adopted of resumed.resumed.adopted) {
        const job = byId(resumed, adopted.id);
        assert.equal(job.state, 'adopted');
        assert.equal(job.receiptId, adopted.receiptId);
    }
    const driftBytesAfter = await readFile(join(ledger.receipts, driftId + '.json'), 'utf8');
    assert.equal(driftBytesAfter, driftBytesBefore, '已出具回执不得被续办覆盖。');
    const afterReceipts = await readdir(ledger.receipts);
    assert.ok(afterReceipts.length >= beforeReceipts.length);
    for (const name of beforeReceipts) assert.ok(afterReceipts.includes(name));
    const afterObjects = await readdir(ledger.objects);
    assert.ok(afterObjects.length >= beforeObjects.length);
    let again = resumed;
    let rounds = 0;
    while (again.resumed.pending.length > 0 && rounds < 4) {
        again = await resumeStation(ledger, mixedFile.pathname, { deadlineMs: 5000 });
        rounds += 1;
    }
    assert.equal(again.resumed.adopted.length, 8);
    assert.deepEqual(again.resumed.pending, []);
    assert.equal(again.budget.highWater, 0);
    assert.deepEqual(again.counts, { adopted: 8 });
    assert.ok(rounds >= 1, '至少经过一轮只办未办范围的续办。');
});

test('放宽截止后续办完成全部迟滞工作，且每份尝试都跑完各自工况才可完整准入', async (t) => {
    const ledger = new Ledger(await folder(t));
    await runStation(ledger, mixedFile.pathname);
    const first = await resumeStation(ledger, mixedFile.pathname, { deadlineMs: 5000 });
    assert.ok(first.jobs.filter((job) => ['completed', 'adopted'].includes(job.state)).length >= 7);
    let report = first;
    let rounds = 0;
    while (report.jobs.some((job) => !['completed', 'adopted'].includes(job.state)) && rounds < 4) {
        report = await resumeStation(ledger, mixedFile.pathname, { deadlineMs: 5000 });
        rounds += 1;
    }
    const settled = report.jobs.filter((job) => ['completed', 'adopted'].includes(job.state));
    assert.equal(settled.length, 8);
    const stable = await receipt(ledger, byId(report, 'stable-full'));
    const laggard = await receipt(ledger, byId(report, 'slow-full-a'));
    const drift = await receipt(ledger, byId(report, 'drift-full'));
    assert.equal(admission(stable, laggard).fullyAdmitted, true);
    const refused = admission(stable, drift);
    assert.equal(refused.fullyAdmitted, false);
    assert.equal(refused.gates.behaviorStable, false);
    const quietLaggard = await receipt(ledger, byId(report, 'slow-quiet'));
    assert.equal(quietLaggard.decision.matrixComplete, false);
    const held = admission(stable, quietLaggard);
    assert.equal(held.fullyAdmitted, false);
    assert.equal(held.gates.eachComplete, false);
});

test('并行上限、统一截止和工作项编号在办理清单边界处被拒绝', () => {
    const base = {
        schema: 1, name: 'edge-list', concurrency: 2, deadlineMs: 2000,
        jobs: [{ id: 'one', image: 'candidate', plan: '../full.json' }],
    };
    assert.throws(() => normalizeWorklist({ ...base, concurrency: 0 }), { code: 'input' });
    assert.throws(() => normalizeWorklist({ ...base, concurrency: 5 }), { code: 'input' });
    assert.throws(() => normalizeWorklist({ ...base, deadlineMs: 50 }), { code: 'input' });
    assert.throws(() => normalizeWorklist({ ...base, jobs: [] }), { code: 'input' });
    assert.throws(() => normalizeWorklist({
        ...base, jobs: [...base.jobs, { id: 'one', image: 'drift', plan: '../full.json' }],
    }), { code: 'input' });
    assert.throws(() => normalizeWorklist({
        ...base, jobs: [{ id: 'two', image: 'unknown', plan: '../full.json' }],
    }), { code: 'input' });
});

test('续办来源必须是完整回执编号，且按构件与工况指纹认领', async (t) => {
    const ledger = new Ledger(await folder(t));
    const report = await runStation(ledger, mixedFile.pathname);
    const driftId = byId(report, 'drift-full').receiptId;
    const resumed = await resumeStation(ledger, mixedFile.pathname,
        { deadlineMs: 5000, from: [driftId] });
    assert.deepEqual(resumed.resumed.adopted.map((item) => item.id), ['drift-full']);
    await assert.rejects(resumeStation(ledger, mixedFile.pathname, { from: ['not-a-digest'] }),
        { code: 'input' });
});

test('工位报告指纹随并行参数与工作范围变化，同一清单保持稳定', async (t) => {
    const list = await readWorklist(mixedFile.pathname);
    const other = structuredClone(list);
    other.concurrency = 1;
    const [a, b, c] = await Promise.all([
        runStation(new Ledger(await folder(t)), list),
        runStation(new Ledger(await folder(t)), list),
        runStation(new Ledger(await folder(t)), other),
    ]);
    assert.equal(a.stationId, b.stationId);
    assert.notEqual(a.stationId, c.stationId);
});

test('迟滞样本与稳定样本在相同工况下输出完全一致，只在耗时上不同', async () => {
    const [stable, slow] = await Promise.all([
        captureRun({ name: 'candidate', plan: full }),
        captureRun({ name: 'laggard', plan: full, timeoutMs: 5000 }),
    ]);
    const stableReceipt = attest({ name: 'candidate', plan: full, ...stable });
    const slowReceipt = attest({ name: 'laggard', plan: full, ...slow });
    assert.equal(slowReceipt.decision.verdict, 'qualified');
    assert.deepEqual(
        slowReceipt.decision.rows.map(({ output }) => output),
        stableReceipt.decision.rows.map(({ output }) => output),
    );
});

test('自建三类样本的独立偏差各有明确结论', async () => {
    const [stable, legacy, drift] = await Promise.all([
        captureRun({ name: 'candidate', plan: full }),
        captureRun({ name: 'legacy', plan: full }),
        captureRun({ name: 'drift', plan: full }),
    ]);
    assert.equal(attest({ name: 'candidate', plan: full, ...stable }).decision.verdict, 'qualified');
    assert.equal(attest({ name: 'legacy', plan: full, ...legacy }).decision.verdict, 'incompatible');
    assert.equal(attest({ name: 'drift', plan: full, ...drift }).decision.verdict, 'rejected');
    const scoped = await captureRun({ name: 'legacy', plan: oldOnly });
    assert.equal(attest({ name: 'legacy', plan: oldOnly, ...scoped }).decision.verdict, 'qualified');
});
