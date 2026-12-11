
import { performance } from 'node:perf_hooks';
import { GateError, need, int, fingerprint, isDigest } from '../common.mjs';
import { readWorklist, maxConcurrency } from './worklist.mjs';
import { runOne } from '../qualify/service.mjs';

const attemptFloorMs = 100;
const attemptCeilingMs = 5000;

export const terminalStates = Object.freeze(['completed', 'started-timeout', 'not-started', 'adopted']);

function stationIdentity(worklist) {
    return fingerprint({
        schema: 1,
        name: worklist.name,
        concurrency: worklist.concurrency,
        deadlineMs: worklist.deadlineMs,
        jobs: worklist.jobs.map(({ id, image, planFingerprint }) => ({ id, image, planFingerprint })),
    });
}

function countBy(jobs, key) {
    const counts = {};
    for (const job of jobs) counts[job[key]] = (counts[job[key]] ?? 0) + 1;
    return counts;
}

function blankResult(job) {
    return {
        id: job.id,
        image: job.image,
        plan: job.plan.name,
        planFingerprint: job.planFingerprint,
        state: null,
        reason: null,
        receiptId: null,
        verdict: null,
        attempts: 0,
        durationMs: 0,
    };
}

/**
 * 在统一截止内以固定并行上限办理工作项。每个尝试拿到的预算只来自剩余时间，
 * 截止一到不再启动新尝试；已启动的被探针超时 SIGKILL 收走，记 started-timeout，
 * 从未拿到工位的记 not-started。完成即归档，操作员可在慢探针运行期间回查。
 */
async function processJobs(ledger, jobs, worklist, deadlineMs, observe) {
    const startedAt = performance.now();
    const deadlineAt = startedAt + deadlineMs;
    const results = new Map(jobs.map((job) => [job.id, blankResult(job)]));
    let cursor = 0;
    let active = 0;
    let highWater = 0;

    function settle(job, patch) {
        const item = { ...results.get(job.id), ...patch };
        results.set(job.id, item);
        if (observe) observe(item);
    }

    async function pump() {
        for (;;) {
            const job = jobs[cursor++];
            if (!job) return;
            const remaining = deadlineAt - performance.now();
            if (remaining < attemptFloorMs) {
                settle(job, {
                    state: 'not-started',
                    reason: remaining <= 0 ? 'deadline-reached' : 'slot-after-budget',
                    attempts: 0,
                });
                continue;
            }
            active += 1;
            if (active > highWater) highWater = active;
            const budget = Math.min(attemptCeilingMs, Math.ceil(remaining));
            const began = performance.now();
            try {
                const outcome = await runOne(ledger, job.image, job.plan, { timeoutMs: budget });
                settle(job, {
                    state: 'completed',
                    reason: null,
                    receiptId: outcome.receipt.id,
                    verdict: outcome.receipt.decision.verdict,
                    reusedReceipt: outcome.reusedReceipt,
                    attempts: 1,
                    durationMs: Math.round(performance.now() - began),
                });
            } catch (error) {
                const durationMs = Math.round(performance.now() - began);
                if (error instanceof GateError && error.code === 'timeout') {
                    settle(job, {
                        state: 'started-timeout',
                        reason: '原生采集未在统一截止内完成。',
                        attempts: 1,
                        durationMs,
                    });
                } else if (error instanceof GateError && error.code === 'probe-start') {
                    settle(job, { state: 'not-started', reason: error.message, attempts: 0, durationMs });
                } else {
                    throw error;
                }
            } finally {
                active -= 1;
            }
        }
    }

    await Promise.all(Array.from({ length: worklist.concurrency }, pump));
    const settledAt = performance.now();
    return {
        results,
        highWater,
        elapsedMs: Math.round(settledAt - startedAt),
        readoutMs: Math.round(performance.now() - settledAt),
    };
}

export async function runStation(ledger, worklistInput, options = {}) {
    const worklist = typeof worklistInput === 'string' ? await readWorklist(worklistInput) : worklistInput;
    int(worklist.concurrency, 1, maxConcurrency, '并行上限');
    const deadlineMs = options.deadlineMs ?? worklist.deadlineMs;
    int(deadlineMs, attemptFloorMs, attemptCeilingMs, '统一截止');
    const { results, highWater, elapsedMs, readoutMs } =
        await processJobs(ledger, worklist.jobs, worklist, deadlineMs, options.observe);
    const jobs = worklist.jobs.map((job) => {
        const item = results.get(job.id);
        need(terminalStates.includes(item.state) && item.state !== 'adopted', 'integrity',
            '存在未办理的工作项。', { id: job.id });
        return item;
    });
    return {
        stationId: stationIdentity(worklist),
        worklist: { name: worklist.name, concurrency: worklist.concurrency, deadlineMs },
        budget: {
            deadlineMs,
            concurrency: worklist.concurrency,
            highWater,
            highWaterReached: highWater === worklist.concurrency,
            elapsedMs,
            readoutMs,
        },
        jobs,
        counts: countBy(jobs, 'state'),
        qualified: jobs.filter((job) => job.verdict === 'qualified').map((job) => job.id),
        incomplete: jobs.filter((job) => job.state !== 'completed')
            .map(({ id, state, reason }) => ({ id, state, reason })),
    };
}

async function loadCandidates(ledger, from) {
    if (from) {
        const ids = from.map((id) => {
            need(isDigest(id), 'input', '续办来源须为完整回执编号。', { id });
            return id;
        });
        need(new Set(ids).size === ids.length, 'input', '续办来源编号重复。');
        return Promise.all(ids.map(async (id) => (await ledger.read(id)).receipt));
    }
    const index = await ledger.list({ limit: 50 });
    return Promise.all(index.items.filter((item) => item.valid)
        .map(async (item) => (await ledger.read(item.id)).receipt));
}

/**
 * 断点续办：先从上一轮回执里认领仍覆盖同一构件和同一工况的工作项，
 * 只对未办范围发起新尝试。已出具的源档和回执保持原样，不会被重跑覆盖。
 */
export async function resumeStation(ledger, file, options = {}) {
    const worklist = await readWorklist(file);
    int(worklist.concurrency, 1, maxConcurrency, '并行上限');
    const deadlineMs = options.deadlineMs ?? worklist.deadlineMs;
    int(deadlineMs, attemptFloorMs, attemptCeilingMs, '统一截止');
    const receipts = await loadCandidates(ledger, options.from ?? null);
    const adopted = [];
    const pending = [];
    for (const job of worklist.jobs) {
        const match = receipts.find((receipt) => receipt.name === job.image
            && receipt.planFingerprint === job.planFingerprint);
        if (match) adopted.push({ job, receipt: match });
        else pending.push(job);
    }
    const { results, highWater, elapsedMs, readoutMs } =
        await processJobs(ledger, pending, worklist, deadlineMs, options.observe);
    for (const { job, receipt } of adopted) {
        results.set(job.id, {
            ...blankResult(job),
            state: 'adopted',
            reason: '上一轮已出具源档，本轮不再重跑。',
            receiptId: receipt.id,
            verdict: receipt.decision.verdict,
        });
    }
    const jobs = worklist.jobs.map((job) => {
        const item = results.get(job.id);
        need(terminalStates.includes(item.state), 'integrity', '存在未办理的工作项。', { id: job.id });
        return item;
    });
    return {
        stationId: stationIdentity(worklist),
        worklist: { name: worklist.name, concurrency: worklist.concurrency, deadlineMs },
        resumed: {
            adopted: adopted.map(({ job, receipt }) => ({ id: job.id, receiptId: receipt.id })),
            pending: pending.map(({ id }) => id),
        },
        budget: {
            deadlineMs,
            concurrency: worklist.concurrency,
            highWater,
            highWaterReached: pending.length > 0 && highWater === worklist.concurrency,
            elapsedMs,
            readoutMs,
        },
        jobs,
        counts: countBy(jobs, 'state'),
        qualified: jobs.filter((job) => job.verdict === 'qualified').map((job) => job.id),
        incomplete: jobs.filter((job) => !['completed', 'adopted'].includes(job.state))
            .map(({ id, state, reason }) => ({ id, state, reason })),
    };
}
