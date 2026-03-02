#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

const CONCURRENCY = 8;

async function getJsonlFiles(dir) {
  const files = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const tasks = [];
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) tasks.push(getJsonlFiles(full));
      else if (e.name.endsWith('.jsonl')) files.push(full);
    }
    const sub = await Promise.all(tasks);
    for (const s of sub) files.push(...s);
  } catch {}
  return files;
}

async function analyzeFile(filePath) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
  const toolCounts = {};
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    try {
      const obj = JSON.parse(line);
      const msg = obj.message || obj;
      const content = msg.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block.type === 'tool_use' && block.name) {
          toolCounts[block.name] = (toolCounts[block.name] || 0) + 1;
        }
      }
    } catch {}
  }
  if (Object.keys(toolCounts).length === 0) return null;
  return toolCounts;
}

async function main() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');

  const projectsDir = join(homedir(), '.claude', 'projects');
  const allFiles = await getJsonlFiles(projectsDir);

  const sessionDistinct = [];   // distinct count per session
  const toolSessionCount = {};  // tool → sessions appeared in
  const trioCount = {};         // sorted trio key → count

  let idx = 0;
  async function worker() {
    while (idx < allFiles.length) {
      const file = allFiles[idx++];
      const toolCounts = await analyzeFile(file);
      if (!toolCounts) continue;
      const tools = Object.keys(toolCounts);
      sessionDistinct.push(tools.length);
      for (const t of tools) {
        toolSessionCount[t] = (toolSessionCount[t] || 0) + 1;
      }
      // Build trio from top 3 by call count
      const top3 = Object.entries(toolCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([name]) => name)
        .sort();
      if (top3.length === 3) {
        const key = top3.join('+');
        trioCount[key] = (trioCount[key] || 0) + 1;
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const sessions = sessionDistinct.length;
  const mean = sessionDistinct.reduce((a, b) => a + b, 0) / sessions;
  sessionDistinct.sort((a, b) => a - b);
  const median = sessionDistinct[Math.floor(sessions / 2)];

  const buckets = [
    { label: '1 type    ', min: 1, max: 1 },
    { label: '2 types   ', min: 2, max: 2 },
    { label: '3 types   ', min: 3, max: 3 },
    { label: '4 types   ', min: 4, max: 4 },
    { label: '5 types   ', min: 5, max: 5 },
    { label: '6-7 types ', min: 6, max: 7 },
    { label: '8-10 types', min: 8, max: 10 },
    { label: '11+ types ', min: 11, max: Infinity },
  ];
  const bucketCounts = buckets.map(b =>
    sessionDistinct.filter(n => n >= b.min && n <= b.max).length
  );

  const sortedTools = Object.entries(toolSessionCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15);
  const sortedTrios = Object.entries(trioCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);

  if (jsonMode) {
    console.log(JSON.stringify({
      sessions, mean: +mean.toFixed(2), median,
      distribution: Object.fromEntries(buckets.map((b, i) => [b.label.trim(), bucketCounts[i]])),
      toolUniversality: Object.fromEntries(sortedTools),
      topTrios: Object.fromEntries(sortedTrios),
    }, null, 2));
    return;
  }

  const bar = (n, max, w = 20) => {
    const filled = Math.round((n / max) * w);
    return '█'.repeat(filled) + '░'.repeat(w - filled);
  };
  const maxBucket = Math.max(...bucketCounts);

  console.log('cc-toolbox — How Many Tools Does Claude Code Use Per Session?');
  console.log('==============================================================');
  console.log(`Sessions analyzed: ${sessions.toLocaleString()}`);
  console.log();

  console.log('Distinct Tool Types Per Session');
  console.log('--------------------------------');
  for (let i = 0; i < buckets.length; i++) {
    const pct = ((bucketCounts[i] / sessions) * 100).toFixed(1);
    const b = bar(bucketCounts[i], maxBucket);
    console.log(`${buckets[i].label} ${b} ${bucketCounts[i].toLocaleString().padStart(5)}  ${pct}%`);
  }

  console.log();
  console.log(`Median: ${median} tool types  |  Mean: ${mean.toFixed(1)}`);

  console.log();
  console.log('Tool Universality (% of sessions each tool appeared in)');
  console.log('----------------------------------------------------------');
  const maxTools = sortedTools[0]?.[1] || 1;
  for (const [name, count] of sortedTools) {
    const pct = ((count / sessions) * 100).toFixed(1);
    const b = bar(count, maxTools, 16);
    console.log(`${name.padEnd(18)} ${b} ${pct}%`);
  }

  console.log();
  console.log('Top Tool Trios (most-used 3 tools per session)');
  console.log('-----------------------------------------------');
  const maxTrio = sortedTrios[0]?.[1] || 1;
  for (const [trio, count] of sortedTrios) {
    const pct = ((count / sessions) * 100).toFixed(1);
    const b = bar(count, maxTrio, 16);
    console.log(`${trio.padEnd(28)} ${b} ${count.toLocaleString().padStart(5)}  ${pct}%`);
  }

  const focused = sessionDistinct.filter(n => n <= 3).length;
  const heavy = sessionDistinct.filter(n => n >= 11).length;
  console.log();
  console.log(`Focused (1-3 types): ${((focused/sessions)*100).toFixed(0)}% of sessions`);
  console.log(`Heavy  (11+ types) : ${((heavy/sessions)*100).toFixed(0)}% of sessions`);
  console.log();
  console.log('→ npx cc-toolbox --json  for raw data');
}

main().catch(e => { console.error(e.message); process.exit(1); });
