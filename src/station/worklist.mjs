
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { int, need, parseJSON, record, token } from '../common.mjs';
import { readPlan } from '../probe/inputs.mjs';
import { available } from '../probe/session.mjs';
import { fingerprintPlan } from '../archive/contract.mjs';

export const maxJobs = 16;
export const maxWorklist = 16 * 1024;
export const maxConcurrency = 4;

export function normalizeWorklist(raw) {
    record(raw, ['schema', 'name', 'concurrency', 'deadlineMs', 'jobs'], '办理清单');
    need(raw.schema === 1, 'input', '未知办理清单版本。');
    const name = token(raw.name, '办理清单名');
    int(raw.concurrency, 1, maxConcurrency, '并行上限');
    int(raw.deadlineMs, 100, 5000, '统一截止');
    need(Array.isArray(raw.jobs), 'input', '办理工作需要向量。');
    int(raw.jobs.length, 1, maxJobs, '工作项数');
    const used = new Set();
    const jobs = raw.jobs.map((item) => {
        record(item, ['id', 'image', 'plan'], '工作项');
        const id = token(item.id, '工作项名');
        need(!used.has(id), 'input', '工作项标识须唯一。', { id });
        used.add(id);
        need(available().includes(item.image), 'input', '仅可安排随仓库构建的固定台架构件。', { image: item.image });
        need(typeof item.plan === 'string' && item.plan.length > 0 && item.plan.length <= 4096,
            'input', '工作项缺少工况清单路径。', { id });
        return { id, image: item.image, plan: item.plan };
    });
    return { schema: 1, name, concurrency: raw.concurrency, deadlineMs: raw.deadlineMs, jobs };
}

async function readLimited(file, max) {
    const fd = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
        const info = await fd.stat();
        need(info.isFile() && info.size > 0 && info.size <= max, 'input', '办理清单文件类型或长度无效。');
        const buffer = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const call = await fd.read(buffer, offset, buffer.length - offset, offset);
            if (!call.bytesRead) break;
            offset += call.bytesRead;
        }
        need(offset === info.size, 'input', '读取过程中办理清单长度改变。');
        return buffer.subarray(0, offset).toString('utf8');
    } finally {
        await fd.close();
    }
}

export async function readWorklist(file) {
    const list = normalizeWorklist(parseJSON(await readLimited(file, maxWorklist), '办理清单'));
    const base = dirname(resolve(file));
    const jobs = [];
    for (const job of list.jobs) {
        const path = isAbsolute(job.plan) ? job.plan : resolve(base, job.plan);
        const plan = await readPlan(path);
        jobs.push({ ...job, path, plan, planFingerprint: fingerprintPlan(plan) });
    }
    return { ...list, jobs };
}
