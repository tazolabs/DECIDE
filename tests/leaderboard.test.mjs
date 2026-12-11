import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { decisionBalanceScore, familyModelRank, frontierPoints, hasCompleteMeasurements, normalizedEfficiency, normalizedLatency, percentileRanks, sortModels, topFamilyModels, validateLeaderboard } from '../site/leaderboard-model.js';
import { publicLeaderboard } from '../tools/export-leaderboard.mjs';

const snapshot = JSON.parse(await readFile(new URL('../site/data/leaderboard.json', import.meta.url), 'utf8'));
const completeModels = snapshot.models.filter(hasCompleteMeasurements);

test('the published snapshot reconciles accuracy and DBS for all 25 priced entries', () => {
  assert.equal(validateLeaderboard(snapshot), snapshot);
  assert.equal(snapshot.questions, 4867);
  assert.equal(snapshot.models.length, 25);
  assert.equal(completeModels.length, 25);
  assert.deepEqual(snapshot.families.map(f => f.id), ['voice', 'business', 'tools', 'routing', 'turns', 'language_switch']);
  const tazo = snapshot.models.find(model => model.id === 'tazo');
  assert.equal(tazo.name, 'Tazo Large');
  assert.equal(tazo.latency_ms, 474);
  assert(Math.abs(tazo.dbs - 71.70088994435005) < 1e-9);
  for (const model of snapshot.models) {
    assert.equal(model.accuracy, model.correct / snapshot.questions);
    if(hasCompleteMeasurements(model)) assert(Math.abs(decisionBalanceScore(model, snapshot.reference) - model.dbs) < 1e-8);
    else assert.equal(model.dbs,null);
  }
});

test('all three table sort modes use the requested direction without mutating the snapshot', () => {
  const original = snapshot.models.map(m => m.id);
  const dbs = sortModels(snapshot.models);
  const accuracy = sortModels(snapshot.models, 'accuracy');
  const latency = sortModels(snapshot.models, 'latency');
  assert.equal(dbs[0].id, 'tazo');
  assert.equal(accuracy[0].name, 'Gemini 2.5 Flash');
  assert.equal(latency[0].id, 'tazo');
  for (let i = 1; i < snapshot.models.length; i++) {
    assert(dbs[i].dbs === null || dbs[i - 1].dbs >= dbs[i].dbs);
    assert(accuracy[i - 1].accuracy >= accuracy[i].accuracy);
    assert(latency[i].latency_ms === null || latency[i - 1].latency_ms <= latency[i].latency_ms);
  }
  assert.deepEqual(snapshot.models.map(m => m.id), original);
  assert.throws(() => sortModels(snapshot.models, 'other'));
});

test('DBS does not depend on currency or time units', () => {
  for (const model of completeModels) {
    const transformed = { ...model, cost_usd: model.cost_usd * 100, latency_ms: model.latency_ms / 1000 };
    const reference = { cost_usd: snapshot.reference.cost_usd * 100, latency_ms: snapshot.reference.latency_ms / 1000 };
    assert(Math.abs(decisionBalanceScore(transformed, reference) - model.dbs) < 1e-8);
  }
});

test('family rankings support the top-five voice table and use DBS as a deterministic tie break', () => {
  for (const family of snapshot.families) {
    if (family.optional) continue;
    const top = topFamilyModels(snapshot.models, family.id);
    assert.equal(top.length, 3);
    for (let i = 1; i < top.length; i++) assert(top[i - 1].families[family.id].accuracy >= top[i].families[family.id].accuracy);
  }
  assert.equal(topFamilyModels(snapshot.models, 'voice')[0].id, 'nirnaya-turbo-1-0');
  assert.deepEqual(topFamilyModels(snapshot.models, 'voice', 5).map(model => model.id),
    ['nirnaya-turbo-1-0', 'tazo', 'perceptron-mk1-5', 'nirnaya-flash-1-0', 'gpt-realtime-2-1']);
  const tiedTurnModels = snapshot.models.filter(m => m.name === 'Gemini 2.5 Flash' || m.name === 'Gemini 2.5 Pro');
  assert.equal(tiedTurnModels[0].families.turns.correct, tiedTurnModels[1].families.turns.correct);
  assert.equal(topFamilyModels(snapshot.models, 'turns')[2].name, 'Gemini 2.5 Flash');
});

test('the Tazo spotlight uses its actual family rank even outside the top five', () => {
  const ranked=topFamilyModels(snapshot.models,'voice',snapshot.models.length);
  assert.equal(familyModelRank(snapshot.models,'voice','tazo'),ranked.findIndex(model=>model.id==='tazo')+1);
  const models=Array.from({length:7},(_,i)=>({id:i===6?'tazo':`model-${i}`,name:`Model ${i}`,dbs:50,
    families:{voice:{accuracy:1-i/10}}}));
  assert.equal(familyModelRank(models,'voice','tazo'),7);
  assert.throws(()=>familyModelRank(models,'voice','missing'));
});

test('normalized latency is bounded, monotonic, median-centered and independent of time units', () => {
  const reference = snapshot.reference.latency_ms;
  assert.equal(normalizedLatency(reference, reference), 50);
  const values = completeModels.map(model => model.latency_ms).sort((a, b) => a - b);
  values.forEach((value, i) => {
    const normalized = normalizedLatency(value, reference);
    assert(normalized > 0 && normalized < 100);
    assert(Math.abs(normalized - normalizedLatency(value / 1000, reference / 1000)) < 1e-12);
    if (i) assert(normalized > normalizedLatency(values[i - 1], reference));
  });
  for (const value of [0, -1, NaN, Infinity]) assert.throws(() => normalizedLatency(value, reference));
  assert.throws(() => normalizedLatency(100, 0));
});

test('the efficiency index reflects measured values, compresses large ratios and is currency-invariant', () => {
  assert.equal(normalizedEfficiency(0, 1), 0);
  assert.equal(normalizedEfficiency(1, 1), 50);
  assert.equal(normalizedEfficiency(4, 1), 80);
  assert(normalizedEfficiency(1.001, 1) - normalizedEfficiency(1, 1) < .03);
  const values = completeModels.map(model => model.accuracy / model.cost_usd).sort((a, b) => a - b);
  const middle=Math.floor(values.length/2);
  const reference = values.length%2 ? values[middle] : (values[middle-1]+values[middle])/2;
  values.forEach((value, i) => {
    const normalized = normalizedEfficiency(value, reference);
    assert(normalized > 0 && normalized < 100);
    assert(Math.abs(normalized - normalizedEfficiency(value / 100, reference / 100)) < 1e-12);
    if (i) assert(normalized > normalizedEfficiency(values[i - 1], reference));
  });
  for (const value of [-1, NaN, Infinity]) assert.throws(() => normalizedEfficiency(value, reference));
  assert.throws(() => normalizedEfficiency(1, 0));
});

test('the efficiency reference uses the median for odd and even model counts without reordering inputs', () => {
  const models = [.3, .1, .2].map((accuracy, i) => ({ id: String(i), accuracy, cost_usd: 1, latency_ms: i + 1 }));
  const odd = frontierPoints(models, { latency_ms: 2 });
  assert.equal(odd.find(point => point.accuracy === .2).y, 50);
  assert.deepEqual(models.map(model => model.accuracy), [.3, .1, .2]);
  const even = frontierPoints(models.slice(1), { latency_ms: 2 });
  assert(Math.abs(even[0].y - 40) < 1e-12);
  assert(Math.abs(even[1].y - 100 * .2 / (.2 + .15)) < 1e-12);
});

test('the top-left frontier preserves the raw efficiency–latency dominance relationships', () => {
  assert.deepEqual(percentileRanks([1, 2, 2, 100]), [0, 50, 50, 100]);
  assert.deepEqual(percentileRanks([1, 2, 2, 100], false), [100, 50, 50, 0]);
  assert.deepEqual(percentileRanks([1]), [50]);
  assert.throws(() => percentileRanks([NaN]));
  const points = frontierPoints(snapshot.models, snapshot.reference);
  assert.equal(points.length, 25);
  for (const point of points) {
    assert(point.x >= 0 && point.x <= 100 && point.y >= 0 && point.y <= 100);
    const dominated = points.some(other => other.x <= point.x && other.y >= point.y && (other.x < point.x || other.y > point.y));
    const rawDominated = points.some(other => other.latency_ms <= point.latency_ms && other.efficiency >= point.efficiency
      && (other.latency_ms < point.latency_ms || other.efficiency > point.efficiency));
    assert.equal(dominated, rawDominated);
    assert.equal(point.frontier, !dominated);
  }
  const tazo = points.find(point => point.id === 'tazo');
  assert.equal(tazo.frontier, true);
  assert.equal(tazo.x, Math.min(...points.map(point => point.x)));
  assert(tazo.x < 50 && tazo.y > 50);
  const efficiencies=completeModels.map(m=>m.accuracy/m.cost_usd).sort((a,b)=>a-b);
  const middle=Math.floor(efficiencies.length/2);
  const median=efficiencies.length%2 ? efficiencies[middle] : (efficiencies[middle-1]+efficiencies[middle])/2;
  assert(Math.abs(tazo.y-normalizedEfficiency(tazo.efficiency,median))<1e-10);
});

test('invalid metrics fail rather than silently changing rankings', () => {
  const invalid = structuredClone(snapshot);
  invalid.models[0].dbs += 1;
  assert.throws(() => validateLeaderboard(invalid));
  invalid.models[0].dbs = snapshot.models[0].dbs;
  invalid.models[0].families.voice.correct += 1;
  assert.throws(() => validateLeaderboard(invalid));
  assert.throws(() => decisionBalanceScore({ accuracy: .8, cost_usd: 0, latency_ms: 100 }, snapshot.reference));
});

test('the public export allowlists aggregates and excludes private analysis fields', () => {
  const mapping = { voice: 'Voice properties', business: 'Business and conversation', tools: 'Tool decisions', routing: 'Graph routing', turns: 'Turn taking', language_switch: 'Language switching' };
  const source = {
    questions: snapshot.questions,
    normalization: { cost_reference_usd: snapshot.reference.cost_usd, latency_reference_seconds: snapshot.reference.latency_ms / 1000 },
    secret: 'must-not-be-exported',
    models: completeModels.map(model => ({
      model: model.name, uses_stt: model.input === 'stt-text', provider: 'test',
      accuracy: model.accuracy, cost: model.cost_usd, latency: model.latency_ms / 1000, balance_score: model.dbs,
      source: '/private/local/path', clip_transcript: 'must-not-be-exported',
      metrics: { overall: { correct: model.correct }, by_family: Object.fromEntries(snapshot.families.filter(family => model.families[family.id]).map(family => [mapping[family.id], {
        selected: family.questions, correct: model.families[family.id].correct, exact_accuracy: model.families[family.id].accuracy,
      }])) },
    })),
  };
  const exported = publicLeaderboard(source);
  assert.equal(exported.models.length, completeModels.length);
  assert.equal(exported.models[0].latency_ms, source.models[0].latency * 1000);
  assert.equal(publicLeaderboard({...source,models:source.models.slice(0,2)}).models.length,2);
  for (const forbidden of ['must-not-be-exported', '/private/local/path', 'clip_transcript', 'TAZO_BEARER_TOKEN']) {
    assert(!JSON.stringify(exported).includes(forbidden));
  }
});
