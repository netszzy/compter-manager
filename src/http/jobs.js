'use strict';
// 本地服务的任务表与进度日志。路由层只通过这里创建/结束任务，避免扫描、动作、修复各写一份。
const U = require('../util');

const jobs = new Map();
let jobSeq = 0;

function runningJobs() {
  return [...jobs.values()].filter(j => j.status === 'running');
}

function createJob(kind, title, meta = {}) {
  const job = {
    id: String(++jobSeq), kind, title, status: 'running', mutating: meta.mutating !== false,
    startedAt: U.nowIso(), finishedAt: null, phase: null, phaseTitle: null, phaseIndex: 0, phaseTotal: 0,
    pct: null, lines: [], seq: 0, result: null, error: null, controller: new AbortController(), ...meta,
  };
  jobs.set(job.id, job);
  // 结束的任务保留 30 分钟供界面回看
  for (const [id, j] of jobs) {
    if (j.status !== 'running' && j.finishedAt && Date.now() - Date.parse(j.finishedAt) > 30 * 60 * 1000) jobs.delete(id);
  }
  return job;
}

function pushLine(job, text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    job.lines.push({ n: ++job.seq, t: Date.now(), text: U.stripAnsi(line).slice(0, 2000) });
  }
  if (job.lines.length > 5000) job.lines.splice(0, job.lines.length - 5000);
}

function finishJob(job, status, result, error) {
  job.status = status;
  job.result = result === undefined ? null : result;
  job.error = error ? String(error && error.message ? error.message : error) : null;
  job.finishedAt = U.nowIso();
  if (job.error) pushLine(job, `错误：${job.error}`);
}

function jobView(job, since = 0) {
  const { controller, ...rest } = job;
  return { ...rest, lines: job.lines.filter(l => l.n > since) };
}

function busyConflict(mutating) {
  const running = runningJobs();
  if (!mutating) return null;
  const blocker = running.find(j => j.mutating);
  return blocker ? `「${blocker.title}」正在运行，请等它结束` : null;
}

module.exports = { jobs, runningJobs, createJob, pushLine, finishJob, jobView, busyConflict };
