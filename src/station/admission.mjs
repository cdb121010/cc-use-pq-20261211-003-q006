
import { compare } from '../qualify/matrix.mjs';
import { need } from '../common.mjs';

const settledStates = new Set(['completed', 'adopted']);

/**
 * 两份尝试的完整准入：工况计划与探针一致、各自覆盖全部要求工况、
 * 两侧均获 qualified 且行为没有差异，缺一不可。
 */
export function admission(left, right) {
    const report = compare(left, right);
    const eachComplete = left.decision.matrixComplete && right.decision.matrixComplete;
    const bothQualified = left.decision.verdict === 'qualified'
        && right.decision.verdict === 'qualified';
    const behaviorStable = report.comparable && report.result.behaviorChanges === 0;
    const gates = {
        comparable: report.comparable,
        eachComplete,
        bothQualified,
        behaviorStable,
    };
    return {
        left: report.left,
        right: report.right,
        excluded: report.excluded,
        gates,
        fullyAdmitted: Object.values(gates).every(Boolean),
        comparison: report.comparable ? report.result : null,
    };
}

/**
 * 工位级对照：从未启动或启动后超时的尝试没有运行物证，只能挂起，
 * 不得据此写成接口不合格。
 */
export async function admitJobs(ledger, report, leftId, rightId) {
    const left = report.jobs.find((job) => job.id === leftId);
    const right = report.jobs.find((job) => job.id === rightId);
    need(left && right, 'not-found', '对照工作项不在本办理清单内。');
    if (!settledStates.has(left.state) || !settledStates.has(right.state)) {
        return {
            fullyAdmitted: false,
            held: [
                { id: leftId, state: left.state },
                { id: rightId, state: right.state },
            ].filter((item) => !settledStates.has(item.state)),
            reason: '存在未跑完各自工况的尝试，不能出具接口合格或不合格结论。',
            gates: { left: left.state, right: right.state },
            comparison: null,
        };
    }
    const [a, b] = await Promise.all([ledger.read(left.receiptId), ledger.read(right.receiptId)]);
    return admission(a.receipt, b.receipt);
}
