#!/usr/bin/env node
import { loadConfig } from './config.mjs';
import { createGitHubClient } from './github/client.mjs';
import { parseRepository, validatePullNumber, retrievePullRequest } from './github/pull-request.mjs';
import { prepareDiff } from './review/prepare.mjs';
import { createReviewProvider } from './review/providers/index.mjs';
import { reviewPreparedDiff } from './review/engine.mjs';
import { buildOperatorReport } from './flop/report.mjs';
import { createReadOnlyFlopClient } from './flop/client.mjs';
import { reconcileLedger } from './flop/reconcile.mjs';
import { buildLivePreflight } from './flop/preflight.mjs';
import { runFlopReview } from './flop/operator.mjs';
import { discoverConfiguredSources, listCatalogModels } from './flop/miner-discovery.mjs';
import { readMinerAdvertisementFile, onboardMinerAdvertisement } from './flop/onboarding.mjs';
import { readMinerRegistry, getMinerRecords, updateMinerRecord } from './flop/miner-registry.mjs';
import { rankMinerRecords } from './flop/miner-ranking.mjs';
import { readLedger } from './flop/ledger.mjs';
import { diagnoseConfiguredEndpoints, probeEndpoint } from './flop/connectivity.mjs';
import { TASKS } from './workloads/catalog.mjs';
import { planWorkload, selectTasks } from './workloads/manager.mjs';
import { buildWorkloadReport } from './workloads/report.mjs';
import { readWorkloadStore } from './workloads/store.mjs';
import { validatorCoverage, validateSavedWorkloadResults } from './workloads/validators.mjs';
import { inspectVoucherPortfolioMetadata } from './flop/voucher-chain.mjs';
import { queryAllVoucherTypes } from './flop/vouchers.mjs';
import { inspectMinerNodeStatus } from './flop/miner-node-status.mjs';

function parseArgs(args) {
  const options = { json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') { options.json = true; continue; }
    if (arg === '--report') { options.report = true; continue; }
    if (arg === '--reconcile') { options.reconcile = true; continue; }
    if (arg === '--preflight') { options.preflight = true; continue; }
    if (arg === '--live-once') { options.liveOnce = true; continue; }
    if (arg === '--discover') { options.discover = true; continue; }
    if (arg === '--connectivity') { options.connectivity = true; continue; }
    if (arg === '--diagnostics') { options.diagnostics = true; continue; }
    if (arg === '--miners') { options.miners = true; continue; }
    if (arg === '--models') { options.models = true; continue; }
    if (arg === '--full') { options.full = true; continue; }
    if (arg === '--verified') { options.verified = true; continue; }
    if (arg === '--tasks') { options.tasks = true; continue; }
    if (arg === '--workload-plan') { options.workloadPlan = true; continue; }
    if (arg === '--workload-report') { options.workloadReport = true; continue; }
    if (arg === '--validator-coverage') { options.validatorCoverage = true; continue; }
    if (arg === '--validate-all') { options.validateAll = true; continue; }
    if (arg === '--validate-results') { options.validateResults = true; continue; }
    if (arg === '--voucher-status') { options.voucherStatus = true; continue; }
    if (arg === '--miner-status') { options.minerStatus = true; continue; }
    if (arg === '--all') { options.allTasks = true; continue; }
    if (arg === '--authorize-live-once') { options.authorizeLiveOnce = true; continue; }
    if (arg === '--repo' || arg === '--pr' || arg === '--provider' || arg === '--model' || arg === '--miner-info' || arg === '--verify-miner' || arg === '--import-miner-ad' || arg === '--task' || arg === '--category' || arg === '--validate-task' || arg === '--validate-category' || arg === '--difficulty' || arg === '--random' || arg === '--parallel' || arg === '--max-task-turns' || arg === '--max-task-tokens' || arg === '--session-budget-flop' || arg === '--per-task-budget-flop' || arg === '--task-timeout-ms') {
      if (options[arg.slice(2)] !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Missing or duplicate value for ${arg}.`);
      const names = { 'miner-info': 'minerInfo', 'verify-miner': 'verifyMiner', 'import-miner-ad': 'importMinerAd', 'task': 'taskIds', 'validate-task': 'validateTask', 'validate-category': 'validateCategory', 'session-budget-flop': 'sessionBudgetFlop', 'per-task-budget-flop': 'perTaskBudgetFlop', 'max-task-turns': 'maxTaskTurns', 'max-task-tokens': 'maxTaskTokens', 'task-timeout-ms': 'taskTimeoutMs' };
      const name = names[arg.slice(2)] ?? arg.slice(2);
      if (name === 'taskIds') (options.taskIds ??= []).push(args[++i]);
      else options[name] = args[++i];
      continue;
    }
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    throw new Error(`Unknown argument: ${arg}.`);
  }
  if (options.help) return options;
  const modes = [options.report, options.reconcile, options.preflight, options.discover, options.connectivity, options.miners, options.models, options.tasks, options.workloadPlan, options.workloadReport, options.validatorCoverage, options.validateAll, options.validateResults, Boolean(options.validateTask), Boolean(options.validateCategory), options.voucherStatus, options.minerStatus, Boolean(options.minerInfo), Boolean(options.verifyMiner), Boolean(options.importMinerAd)].filter(Boolean);
  if (modes.length > 1) throw new Error('Choose only one report, discovery, or miner inspection command.');
  if (options.authorizeLiveOnce && !options.liveOnce) throw new Error('--authorize-live-once is only valid with --live-once.');
  if (options.liveOnce && !options.authorizeLiveOnce) throw new Error('--live-once requires the explicit --authorize-live-once acknowledgement.');
  if (options.diagnostics && !options.discover) throw new Error('--diagnostics is only valid with --discover.');
  if (options.full && !options.discover) throw new Error('--full is only valid with --discover.');
  if (options.verified && !options.miners) throw new Error('--verified is only valid with --miners.');
  if ([options.taskIds, options.category, options.difficulty, options.random, options.allTasks, options.parallel, options.maxTaskTurns, options.maxTaskTokens, options.sessionBudgetFlop, options.perTaskBudgetFlop, options.taskTimeoutMs].some(value => value !== undefined) && !options.workloadPlan) throw new Error('Task selectors and limits require --workload-plan.');
  if (options.workloadPlan && [Boolean(options.tasks), Boolean(options.workloadReport)].some(Boolean)) throw new Error('Task listing, planning, and report are separate commands.');
  if (options.workloadPlan && [Boolean(options.taskIds?.length), Boolean(options.category), Boolean(options.difficulty), options.random != null, Boolean(options.allTasks)].filter(Boolean).length !== 1) throw new Error('Choose exactly one workload selector: --task, --category, --difficulty, --random, or --all.');
  if (modes.length) return options;
  if (!options.repo || !options.pr || (!options.provider && !options.liveOnce)) throw new Error('Usage: npm start -- --repo owner/repository --pr 123 --provider local|openai|flop [--json]');
  if (options.liveOnce && options.provider) throw new Error('Do not combine --live-once with --provider.');
  if (!options.liveOnce && !options.provider) throw new Error('--provider is required unless --live-once is selected.');
  if (options.provider && !['local', 'openai', 'flop'].includes(options.provider)) throw new Error('--provider must be local, openai, or flop.');
  options.repository = parseRepository(options.repo);
  options.pr = validatePullNumber(options.pr);
  return options;
}

function printOperatorReport(report) {
  const humanFlop = raw => {
    const amount = BigInt(raw || '0');
    const whole = amount / 1_000_000_000_000_000_000n;
    const fraction = (amount % 1_000_000_000_000_000_000n).toString().padStart(18, '0').replace(/0+$/, '');
    return fraction ? `${whole}.${fraction}` : String(whole);
  };
  console.log('## Malto Flops — FLOP Testnet report');
  console.log(`Network: ${report.network}`);
  console.log(`Wallet balance: ${report.walletBalance.status === 'available' ? `${report.walletBalance.amount} FLOP` : 'unavailable'}`);
  console.log(`Miner availability: ${report.minerAvailability.status}${report.minerAvailability.offerCount == null ? '' : ` (${report.minerAvailability.offerCount} offers)`}`);
  console.log(`Last inference status: ${report.lastInferenceStatus}`);
  console.log(`Total FLOP spent (finalized miner payments, excludes network fees): ${humanFlop(report.totals.totalSpentRaw)} FLOP`);
  console.log(`Pending payments: ${report.totals.pendingPayments}`);
  console.log(`Finalized payments: ${report.totals.finalizedPayments}`);
  console.log(`Failed payments: ${report.totals.failedPayments}`);
  console.log(`Verified voucher balance: unavailable`);
  console.log(`Pending voucher rewards: unavailable`);
  console.log(`Reward efficiency: unavailable (no verified voucher query)`);
  console.log(`\nMiner performance: ${JSON.stringify(report.totals.miners)}`);
  console.log(`Model performance: ${JSON.stringify(report.totals.models)}`);
  console.log('\nRead-only report. No inference or transactions submitted.');
}

function printHuman(result) {
  console.log('## Malto Flops — Code Review');
  console.log(`Repository: ${result.repository.fullName}`);
  console.log(`Pull Request: #${result.pullRequest.number}`);
  console.log(`Provider: ${result.provider}`);
  if (result.operation) console.log(`FLOP operation: ${JSON.stringify(result.operation)}`);
  for (const severity of ['critical', 'high', 'medium', 'low']) console.log(`${severity[0].toUpperCase()}${severity.slice(1)}: ${result.counts[severity]}`);
  console.log('\nFindings:');
  if (result.findings.length === 0) console.log('No actionable findings identified.');
  for (const finding of result.findings) {
    console.log(`\n[${finding.severity.toUpperCase()}] ${finding.title}`);
    console.log(`File: ${finding.file}`);
    console.log(`Line: ${finding.line}`);
    console.log(`Description: ${finding.description}`);
    console.log(`Evidence: ${finding.evidence}`);
    console.log(`Recommendation: ${finding.recommendation}`);
  }
  console.log('\nReview completed.');
  if (result.operation?.mode === 'dry-run-quote') console.log(`FLOP quoted (raw): ${result.operation.quotedRaw}\nInference submitted: no\nBlockchain transactions: 0`);
  else if (result.operation?.mode === 'live-testnet') console.log(`FLOP settlement: ${result.operation.settlementStatus}\nTransaction: ${result.operation.txHash || 'not confirmed'}\nVoucher rewards: unverified`);
  else console.log('FLOP spent: 0\nBlockchain transactions: 0');
  console.log('GitHub comments: 0');
}

try {
  const config = loadConfig();
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
      console.log('Malto Flops\n\nReview: npm start -- --repo owner/repository --pr 123 --provider local|openai|flop [--json]\nConnectivity diagnostics: npm start -- --connectivity [--json]\nFLOP report: npm start -- --report [--json]\nDiscover miners: npm start -- --discover [--model model-id] [--full] [--diagnostics] [--json]\nList models: npm start -- --models [--json]\nList registry: npm start -- --miners [--verified] [--json]\nMiner details: npm start -- --miner-info SS58_ADDRESS [--json]\nMiner node status (read-only): npm start -- --miner-status [--json]\nImport signed miner ad: npm start -- --import-miner-ad FILE [--json]\nReverify miner: npm start -- --verify-miner SS58_ADDRESS [--json]\nList 50 workloads: npm start -- --tasks [--json]\nPlan only: npm start -- --workload-plan --task MF-001|--category math|--difficulty hard|--random 5|--all --session-budget-flop N --per-task-budget-flop N [--parallel 2] [--json]\nValidator coverage: npm start -- --validator-coverage [--json]\nRevalidate saved output: npm start -- --validate-results [--json]\nRevalidate task/category/all saved output: npm start -- --validate-task MF-001|--validate-category math|--validate-all [--json]\nVoucher runtime metadata diagnostics: npm start -- --voucher-status [--json]\nWorkload report: npm start -- --workload-report [--json]\nReconcile ledger: npm start -- --reconcile [--json]\nRead-only FLOP preflight: npm start -- --preflight [--json]');
  } else if (options.connectivity) {
    const sdk = await import('@flop-labs/sdk');
    let ledger = { entries: [] };
    try { ledger = await readLedger(config.flopLedgerPath); } catch { /* diagnostics must continue if local history is unavailable */ }
    const result = await diagnoseConfiguredEndpoints(config, { sdk, ledgerEntries: ledger.entries });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('## Malto Flops — Read-only connectivity diagnostics');
      for (const check of result.checks) console.log(`${check.status.padEnd(22)} ${check.name}: ${check.endpoint ?? 'not configured'} (${check.durationMs} ms)${check.detail ? ` — ${check.detail}` : ''}`);
      console.log('\nProxy environment variables are shown as set/unset only; their values are not displayed.');
    }
  } else if (options.tasks) {
    const result = TASKS.map(({ id, title, category, difficultyLevel, description, taskText, expectedOutput, estimatedTurns, estimatedInputTokens, estimatedOutputTokens, computationalDensity, expectedGnRange, successCriteria, validationMethod, turnPlan }) => ({ id, title, category, difficulty: difficultyLevel, description, taskText, expectedOutput, estimatedTurns, estimatedInputTokens, estimatedOutputTokens, computationalDensity, expectedGnRange, successCriteria, validationMethod, turnPlan }));
    if (options.json) console.log(JSON.stringify({ count: result.length, tasks: result }, null, 2));
    else { console.log('## Malto Flops — 50 görevlik hesaplama havuzu'); for (const row of result) console.log(`${row.id} | ${row.category} | ${row.difficulty} | ${row.title}`); }
  } else if (options.validateAll || options.validateResults || options.validateTask || options.validateCategory) {
    const store = await readWorkloadStore();
    const ids = options.validateTask ? [options.validateTask] : null;
    const category = options.validateCategory ?? null;
    const result = validateSavedWorkloadResults(store.results, { ids, category });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('## Malto Flops — Kaydedilmiş görev sonuçlarının doğrulanması');
      console.log(`Seçilen: ${result.selected} | Sonuç bulunan: ${result.savedResults}`);
      console.log(`Passed/failed/inconclusive/not_validated: ${result.summary.passed}/${result.summary.failed}/${result.summary.inconclusive}/${result.summary.not_validated}`);
      for (const row of result.rows) console.log(`${row.taskId} | ${row.status} | ${row.title}${row.reason ? ` | ${row.reason}` : ''}`);
      console.log('Sonuç deposu değiştirilmedi; eksik inference sonucu üretilmedi.');
    }
  } else if (options.validatorCoverage) {
    const result = validatorCoverage();
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`## Malto Flops — Validator kapsamı\nTam bağımsız kontrol: ${result.full}/${result.total}\nKısmi bağımsız kontrol: ${result.partial}\nValidator bulunmuyor: ${result.notValidated}`);
      for (const item of result.tasks) if (item.status === 'not_validated') console.log(`${item.id} | ${item.status} | ${item.title}`);
    }
  } else if (options.voucherStatus) {
    let result;
    let connection;
    try {
      const sdk = await import('@flop-labs/sdk');
      const endpoint = sdk.getFlopNetworkProfile('testnet').rpc;
      const rpcProbe = await probeEndpoint({ name: 'FLOP Testnet RPC', url: endpoint, kind: 'rpc' });
      if (rpcProbe.status !== 'reachable') {
        const portfolio = await queryAllVoucherTypes({ address: config.flopAgentAddress, miner: config.flopMiner });
        result = { status: 'unavailable', address: config.flopAgentAddress || null, miner: config.flopMiner || null, balanceRaw: null, history: null, finalizedBlockHash: null, candidates: [], ...portfolio, rpcStatus: rpcProbe.status, reason: `Finalized runtime metadata unavailable: ${rpcProbe.status}${rpcProbe.detail ? ` — ${rpcProbe.detail}` : ''}` };
      } else {
        connection = await createReadOnlyFlopClient(config, { sdk });
        result = await inspectVoucherPortfolioMetadata(connection.api, { address: config.flopAgentAddress, miner: config.flopMiner });
      }
    } catch (error) {
      const portfolio = await queryAllVoucherTypes({ address: config.flopAgentAddress, miner: config.flopMiner });
      result = { status: 'unavailable', address: config.flopAgentAddress || null, miner: config.flopMiner || null, balanceRaw: null, history: null, finalizedBlockHash: null, candidates: [], ...portfolio, reason: `Finalized runtime metadata could not be read: ${String(error?.message || 'RPC read failed').slice(0, 300)}` };
    } finally { if (connection) await connection.disconnect(); }
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('## Malto Flops — Voucher read-only diagnostics');
      console.log(`Status: ${result.status}`);
      console.log(`Agent: ${result.address || 'not configured'}`);
      console.log(`Miner: ${config.flopMiner || 'not configured'}`);
      console.log(`Finalized block: ${result.finalizedBlockHash || 'unavailable'}`);
      console.log(`Metadata candidates: ${JSON.stringify(result.candidates || [])}`);
      console.log('\nVoucher types:');
      for (const voucher of result.vouchers || []) {
        const balanceText = voucher.balanceRaw === null ? 'unavailable' : `${voucher.balanceRaw} ${voucher.unit || ''}`.trim();
        const pendingText = voucher.pendingRaw === null ? 'unavailable' : `${voucher.pendingRaw} ${voucher.unit || ''}`.trim();
        console.log(`- ${voucher.type}: status=${voucher.status} owner=${voucher.address || 'not configured'} balance=${balanceText} pending=${pendingText}${voucher.reason ? ` — ${voucher.reason}` : ''}`);
      }
      const totalText = result.summary?.verifiedTotalRaw == null
        ? 'unavailable (verified only; pending/unavailable/unknown excluded)'
        : `${result.summary.verifiedTotalRaw} ${result.summary.unit || ''}`.trim();
      console.log(`\nVerified total: ${totalText}`);
      console.log(`Counts: verified=${result.summary?.counts?.verified ?? 0} pending=${result.summary?.counts?.pending ?? 0} unavailable=${result.summary?.counts?.unavailable ?? 0} unknown=${result.summary?.counts?.unknown ?? 0}`);
      console.log(`Reason: ${result.reason}`);
      console.log('No voucher asset ID was inferred. No transaction was submitted.');
    }
  } else if (options.minerStatus) {
    let localRecords = [];
    try { localRecords = getMinerRecords(await readMinerRegistry(config.flopMinerRegistryPath)); } catch { /* local evidence is optional */ }
    let result;
    if (!config.flopMiner) {
      result = await inspectMinerNodeStatus({ miner: '', localRecords });
    } else {
      let connection;
      try {
        const sdk = await import('@flop-labs/sdk');
        const endpoint = sdk.getFlopNetworkProfile('testnet').rpc;
        const rpcProbe = await probeEndpoint({ name: 'FLOP Testnet RPC', url: endpoint, kind: 'rpc' });
        if (rpcProbe.status !== 'reachable') {
          result = await inspectMinerNodeStatus({ miner: config.flopMiner, api: null, sdk, localRecords });
          result = { ...result, rpcStatus: rpcProbe.status, errors: [`FLOP Testnet RPC unreachable (${rpcProbe.status})${rpcProbe.detail ? `: ${rpcProbe.detail}` : ''}`] };
        } else {
          connection = await createReadOnlyFlopClient(config, { sdk });
          result = await inspectMinerNodeStatus({ miner: config.flopMiner, api: connection.api, sdk, localRecords });
        }
      } catch (error) {
        result = await inspectMinerNodeStatus({ miner: config.flopMiner, api: null, sdk: null, localRecords });
        result = { ...result, errors: [`Miner status read failed: ${String(error?.message || 'RPC error').slice(0, 240)}`] };
      } finally { if (connection) await connection.disconnect(); }
    }
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('## Malto Flops — Miner node status (read-only)');
      console.log(`Miner: ${result.miner.value || 'not configured'} [${result.miner.status}]`);
      console.log(`Registration: ${result.registration.value} [${result.registration.status}]${result.registration.registeredAtBlock ? ` (block ${result.registration.registeredAtBlock})` : ''}`);
      console.log(`Activation: ${result.activation.value === null ? 'unavailable' : result.activation.value} [${result.activation.status}]`);
      console.log(`Operational state: ${result.operationalState.value} [${result.operationalState.status}]`);
      console.log(`Stake: status=${result.stake.status} self=${result.stake.selfStakeRaw ?? 'unavailable'} delegated=${result.stake.delegatedStakeRaw ?? 'unavailable'} commission=${result.stake.commissionRate ?? 'unavailable'} rewards=${result.stake.totalRewardsEarnedRaw ?? 'unavailable'} sponsors=${result.stake.sponsorPositionsCount ?? 'unavailable'}`);
      console.log(`Models: ${result.models.value ? result.models.value.join(', ') : 'unavailable'} [${result.models.status}]`);
      console.log(`Capacity: verified=${result.capacity.verifiedCapacity ?? 'unavailable'} [${result.capacity.capacityStatus}] hint=${result.capacity.capacityHint ?? 'unavailable'} [${result.capacity.capacityHintStatus}]`);
      console.log(`Last verified: ${result.lastVerifiedAt || 'unavailable'} | Checked: ${result.checkedAt}`);
      console.log(`Source: ${result.source}`);
      for (const err of result.errors || []) console.log(`Note: ${err}`);
      console.log('Read-only status check. No signing, staking, status update, or transaction was submitted.');
    }
  } else if (options.workloadPlan) {
    const tasks = selectTasks({ ids: options.taskIds ?? [], category: options.category ?? null, difficulty: options.difficulty ?? null, randomCount: options.random == null ? null : Number(options.random) });
    const plan = planWorkload({ tasks, sessionBudgetFlop: options.sessionBudgetFlop, perTaskBudgetFlop: options.perTaskBudgetFlop, parallelism: options.parallel == null ? 1 : Number(options.parallel), maxTaskTurns: options.maxTaskTurns == null ? 5 : Number(options.maxTaskTurns), maxTaskTokens: options.maxTaskTokens == null ? 4_000 : Number(options.maxTaskTokens), timeoutMs: options.taskTimeoutMs == null ? 120_000 : Number(options.taskTimeoutMs) });
    if (options.json) console.log(JSON.stringify(plan, null, 2));
    else {
      console.log('## Malto Flops — Görev planı (dry-run)');
      console.log(`Görev: ${plan.taskCount} | Paralellik: ${plan.parallelism} | Toplam bütçe üst sınırı: ${plan.sessionBudgetRaw} raw FLOP | En kötü durum rezerv sınırı: ${plan.worstCaseReservedRaw} raw FLOP`);
      console.log(`Tahmini token: ${plan.expectedInputTokens} giriş + ${plan.expectedOutputTokens} çıkış | Tahmini G_n: ${plan.expectedGnRange.min}–${plan.expectedGnRange.max} (doğrulanmadı)`);
      console.log(`Gerçek quote: ${plan.quoteStatus}`);
      for (const item of plan.tasks) console.log(`${item.id} | ${item.title} | ${item.estimatedTurns} tur | ${item.estimatedInputTokens}+${item.estimatedOutputTokens} token | ${item.budgetCapRaw} raw cap`);
      console.log('Yalnızca plan oluşturuldu. Inference gönderilmedi; işlem imzalanmadı; FLOP harcanmadı.');
    }
  } else if (options.workloadReport) {
    const store = await readWorkloadStore();
    const result = buildWorkloadReport(store.results);
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('## Malto Flops — 50 görev genel raporu');
      console.log(`Havuz: ${result.catalogTaskCount} | Finalized tamamlanan: ${result.completedTaskCount} | Başarısız/doğrulanmamış: ${result.failedOrUnverifiedTaskCount}`);
      console.log(`Pending settlement: ${result.pendingSettlementTaskCount} | Unknown: ${result.unknownTaskCount} | Validator passed/failed/inconclusive/not validated: ${result.validationSummary.passed}/${result.validationSummary.failed}/${result.validationSummary.inconclusive}/${result.validationSummary.not_validated}`);
      console.log(`Validator coverage full/partial/missing: ${result.validatorCoverage.full}/${result.validatorCoverage.partial}/${result.validatorCoverage.notValidated}`);
      console.log(`Token: ${result.totalPromptTokens} giriş + ${result.totalCompletionTokens} çıkış | G_n: ${result.totalVerifiedGn ?? 'unavailable'} | Harcama: ${result.totalFinalizedSpendRaw ?? 'unavailable'} raw FLOP`);
      console.log(`Tahmini Agent voucher: ${result.estimatedAgentVoucherRaw ?? 'unavailable'} | Zincirde doğrulanmış voucher: ${result.chainVerifiedAgentVoucherRaw ?? 'unavailable'}`);
      console.log(`Kategori performansı: ${JSON.stringify(result.categoryPerformance)}`);
      console.log(`Zorluk performansı: ${JSON.stringify(result.difficultyPerformance)}`);
      console.log(`Voucher durumu: ${result.voucherStatus}`);
    }
  } else if (options.models) {
    const registry = await readMinerRegistry(config.flopMinerRegistryPath);
    const sdk = await import('@flop-labs/sdk');
    const models = await listCatalogModels({ sdk, gatewayUrl: config.flopGatewayUrl, registryRecords: registry.records });
    if (options.json) console.log(JSON.stringify({ source: `${config.flopGatewayUrl}/v1/models`, models }, null, 2));
    else {
      console.log('## Malto Flops — Gateway models');
      for (const item of models) console.log(`${item.modelId} | hash: ${item.modelHash ?? 'unavailable'} | precision: ${item.precision ?? 'unavailable'} | offers in local evidence: ${item.signedOffersInLocalEvidence} | endpoint ads: ${item.matchingEndpointAdvertisements} | verified miners: ${item.verifiedMinerCount} | registry: ${item.registryStatus}`);
      console.log('Catalog availability does not prove miner availability or Gateway admission.');
    }
  } else if (options.importMinerAd || options.verifyMiner) {
    const sdk = await import('@flop-labs/sdk');
    let advertisement;
    if (options.importMinerAd) advertisement = await readMinerAdvertisementFile(options.importMinerAd);
    else {
      const registry = await readMinerRegistry(config.flopMinerRegistryPath);
      const previous = getMinerRecords(registry, options.verifyMiner).find(row => row.endpointAd);
      if (!previous) throw new Error('Miner has no imported signed endpoint advertisement in the local registry.');
      advertisement = previous.endpointAd;
      await updateMinerRecord(config.flopMinerRegistryPath, options.verifyMiner, { verificationStatus: 'unverified', verificationReason: 'Fresh offer and readiness evidence is being checked; prior verification is not eligible during revalidation.' });
    }
    const connection = await createReadOnlyFlopClient(config, { sdk });
    try {
      const record = await onboardMinerAdvertisement({ advertisement, sdk, api: connection.api, config });
      if (options.json) console.log(JSON.stringify({ record, safety: { readOnly: true, walletSigning: false, transactionSubmitted: false, inferenceSubmitted: false, flopSpent: false } }, null, 2));
      else {
        console.log('## Malto Flops — Miner onboarding');
        console.log(`Miner: ${record.miner}`);
        console.log(`Model: ${record.model} (${record.offerModelHash}, precision ${record.precision})`);
        console.log(`Endpoint: ${record.endpoint}`);
        console.log(`Offer nonce/expiry: ${record.offerNonce} / ${record.offerExpiry}`);
        console.log(`Minimum escrow: ${record.minimumEscrowRaw} raw FLOP`);
        console.log('Expected inference cost: unavailable until a request-specific quote is made');
        console.log('Estimated transaction fees: unavailable (not estimated)');
        console.log('Total wallet exposure: unavailable until the request quote is known');
        console.log('Potential voucher ceiling: unavailable until finalized eligible settlement');
        console.log('Verified voucher credit: unavailable');
        console.log('Historical settlement reliability: unavailable without sufficient local finalized history');
        console.log(`Advertisement signature: verified`);
        console.log(`Offer signature: verified`);
        console.log(`Readiness: ${record.readinessVerificationTimestamp}, expires ${record.readinessExpiresAt}`);
        console.log('Registry evidence saved. No wallet signing, transaction, inference, or payment occurred.');
      }
    } finally { await connection.disconnect(); }
  } else if (options.miners || options.minerInfo) {
    const registry = await readMinerRegistry(config.flopMinerRegistryPath);
    const rows = options.minerInfo ? getMinerRecords(registry, options.minerInfo) : getMinerRecords(registry);
    const history = await readLedger(config.flopLedgerPath);
    const result = rankMinerRecords(rows, { model: options.model, ledgerEntries: history.entries });
    const displayed = options.verified ? result.filter(row => row.eligible) : result;
    if (options.json) console.log(JSON.stringify({ registry: config.flopMinerRegistryPath, records: displayed }, null, 2));
    else if (displayed.length === 0) console.log(options.miners && options.verified ? 'No current eligible verified miners in the local registry.' : options.minerInfo ? 'Miner not found in local registry.' : 'Local miner registry is empty. Run --discover to scan configured sources.');
    else for (const item of displayed) console.log(`${item.miner} | ${item.model ?? 'model unknown'} | ${item.verificationStatus} | ${item.eligible ? 'eligible' : 'not eligible'} | endpoint: ${item.endpoint ?? 'unavailable'} | source: ${item.discoverySource}`);
  } else if (options.discover) {
    const sdk = await import('@flop-labs/sdk');
    let ledger = { entries: [] };
    try { ledger = await readLedger(config.flopLedgerPath); } catch { /* diagnostics must continue if local history is unavailable */ }
    const diagnostic = options.diagnostics ? await diagnoseConfiguredEndpoints(config, { sdk, ledgerEntries: ledger.entries }) : null;
    let connection;
    let connectionFailure = null;
    const rpcCheck = diagnostic?.checks.find(item => item.name === 'FLOP Testnet RPC') ?? await probeEndpoint({ name: 'FLOP Testnet RPC', url: sdk.getFlopNetworkProfile('testnet').rpc, kind: 'rpc' });
    if (rpcCheck.status !== 'reachable') connectionFailure = `RPC connectivity check is ${rpcCheck.status}: ${rpcCheck.detail}`;
    else {
      try { connection = await createReadOnlyFlopClient(config, { sdk }); }
      catch (error) { connectionFailure = error.message; }
    }
    const controller = new AbortController();
    const interrupt = () => controller.abort(new Error('Discovery cancelled by operator.'));
    process.once('SIGINT', interrupt);
    try {
      const result = await discoverConfiguredSources({ config, sdk, api: connection?.api ?? null, registryPath: config.flopMinerRegistryPath, modelFilter: options.model ?? null, full: options.full, signal: controller.signal, onProgress: options.json ? undefined : ({ completed, total }) => { process.stderr.write(`\rDiscovery: ${completed}/${total} candidates checked`); } });
      if (!options.json) process.stderr.write('\n');
      if (connectionFailure) result.failures.unshift({ source: 'official-testnet-rpc', error: connectionFailure });
      const rows = result.records;
      const history = await readLedger(config.flopLedgerPath);
      const ranked = rankMinerRecords(rows, { model: options.model, ledgerEntries: history.entries });
      const complete = result.failures.length === 0 && !result.truncated && !result.cancelled && result.endpointAdvertisementSource.status !== 'unavailable';
      const output = { discoveryStatus: result.cancelled ? 'cancelled' : complete ? (rows.length ? 'complete' : 'complete_empty') : 'partial', rateLimited: result.rateLimited, scannedCandidateCount: result.candidateCount, scannedRecords: rows.length, candidateLimitReached: result.truncated, endpointAdvertisementSource: result.endpointAdvertisementSource, sources: result.sources, failures: result.failures, ...(diagnostic ? { diagnostics: diagnostic } : {}), catalogModels: result.catalogModels, discoveredRecords: rows.length, discoveredMiners: new Set(rows.map(row => row.miner)).size, independentlyVerified: rows.filter(row => row.verificationStatus === 'verified').length, records: ranked, safety: { readOnly: true, inferenceSubmitted: false, transactionSigned: false, paymentMade: false } };
      if (options.json) console.log(JSON.stringify(output, null, 2));
      else {
        console.log('## Malto Flops — Miner discovery');
        console.log(`Catalog models: ${result.catalogModels.length}`);
        console.log(`Discovered records: ${rows.length} (${output.discoveredMiners} unique miners)`);
        console.log(`Independently verified: ${output.independentlyVerified}`);
        console.log(`Discovery status: ${output.discoveryStatus}`);
        if (output.rateLimited) console.log('Offer source rate limited; further candidates were not scheduled.');
        console.log(`Endpoint advertisements: unavailable (${result.endpointAdvertisementSource.reason})`);
        if (result.truncated) console.log(`Candidate limit reached (${config.flopDiscoveryMaxMiners}); increase FLOP_DISCOVERY_MAX_MINERS for a broader scan.`);
        for (const failure of result.failures) console.log(`Source unavailable (${failure.source}): ${failure.error}`);
        for (const item of ranked) console.log(`${item.miner} | ${item.model ?? 'model unknown'} | ${item.verificationStatus} | ${item.endpoint ?? 'endpoint missing'} | ${item.verificationReason ?? 'verified'}`);
        console.log('Read-only discovery. No inference submitted, transaction signed, or payment made.');
      }
      if (result.cancelled) process.exitCode = 130;
    } finally { process.removeListener('SIGINT', interrupt); if (connection) await connection.disconnect(); }
  } else if (options.report) {
    const report = await buildOperatorReport(config);
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else printOperatorReport(report);
  } else if (options.reconcile) {
    const connection = await createReadOnlyFlopClient(config);
    try {
      const result = await reconcileLedger({ ledgerPath: config.flopLedgerPath, api: connection.api, sdk: await import('@flop-labs/sdk') });
      if (options.json) console.log(JSON.stringify({ ...result, transactionsSubmitted: 0, inferenceResubmitted: false }, null, 2));
      else {
        console.log('## Malto Flops — Settlement reconciliation');
        console.log(`Entries checked: ${result.reconciled}`);
        for (const entry of result.results) console.log(`${entry.id}: ${entry.outcome}`);
        console.log(`Voucher status: ${result.voucherStatus}`);
        console.log('No transactions submitted. No inference resubmitted.');
      }
    } finally { if (connection) await connection.disconnect(); }
  } else if (options.preflight) {
    const result = await buildLivePreflight({ config });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('## Malto Flops — FLOP Testnet preflight');
      console.log(`Status: ${result.status}`);
      console.log(`Genesis: ${result.genesis.verified ? 'verified' : 'unavailable/mismatch'}${result.genesis.connected ? ` (${result.genesis.connected})` : ''}`);
      console.log(`Wallet: ${result.wallet.address || 'not configured'} (${result.wallet.status}${result.wallet.balance == null ? '' : `, ${result.wallet.balance} FLOP`})`);
      console.log(`Miner: ${result.selectedMiner || 'not configured'}`);
      console.log(`Model: ${typeof result.selectedModel === 'string' ? result.selectedModel : result.selectedModel?.modelHash || 'not configured'}${result.selectedModel?.precision == null ? '' : ` (precision ${result.selectedModel.precision})`}`);
      console.log(`Signed offer: ${result.offer.status}${result.offer.signedOffer ? ` (nonce ${result.offer.signedOffer.nonce}, expires block ${result.offer.signedOffer.expiry}, minimum escrow ${result.offer.signedOffer.minEscrowRaw} raw)` : ''}`);
      console.log(`Endpoint advertisement: ${result.endpointAdvertisement.status}`);
      console.log(`Session readiness proof: ${result.sessionReadiness.status}`);
      console.log(`Opening evidence: ${result.openingEvidence.status}`);
      console.log(`Quote: ${result.quote ? `${result.quote.requiredRaw} raw required; escrow ${result.quote.escrowRaw}; opening fee ${result.quote.openingFeeRaw}; refund reserve ${result.quote.settlementRefundReserveRaw}; remaining ${result.quote.expectedRemainingRaw ?? 'insufficient'}` : 'unavailable'}`);
      console.log(`Voucher conditions: ${result.voucherConditions}`);
      for (const blocker of result.blockers) console.log(`BLOCKER: ${blocker}`);
      console.log('Read-only preflight. No wallet opened, inference submitted, or transaction signed.');
    }
  } else if (options.liveOnce) {
    const client = createGitHubClient({ token: config.githubToken, apiUrl: config.githubApiUrl });
    const retrieved = await retrievePullRequest(client, options.repository, options.pr);
    const prepared = prepareDiff(retrieved.diff, { maxDiffChars: config.maxDiffChars });
    await runFlopReview({ files: prepared.included, config, authorizeLiveOnce: true });
  } else {
    if (options.provider !== 'flop' && !config.dryRun) throw new Error('Local and OpenAI providers require DRY_RUN=true.');
    const provider = createReviewProvider(options.provider, config);
    const client = createGitHubClient({ token: config.githubToken, apiUrl: config.githubApiUrl });
    const retrieved = await retrievePullRequest(client, options.repository, options.pr);
    const prepared = prepareDiff(retrieved.diff, { maxDiffChars: config.maxDiffChars });
    const review = await reviewPreparedDiff(prepared, provider);
    const counts = Object.fromEntries(['critical', 'high', 'medium', 'low'].map(severity => [severity, review.findings.filter(item => item.severity === severity).length]));
    const result = {
      repository: retrieved.repository,
      pullRequest: { number: retrieved.pullRequest.number, title: retrieved.pullRequest.title, author: retrieved.pullRequest.author, state: retrieved.pullRequest.state, draft: retrieved.pullRequest.draft },
      provider: review.provider,
      counts,
      includedFiles: prepared.includedFiles,
      skippedFiles: prepared.skippedFiles,
      findings: review.findings,
      safety: { dryRun: config.dryRun, flopSpent: false, blockchainTransactions: false, commentsPublished: false }
    };
    if (provider.operation) {
      result.operation = provider.operation;
      result.safety = { dryRun: config.dryRun, flopSpent: provider.operation.settlementStatus === 'settled', blockchainTransactions: Boolean(provider.operation.txHash), commentsPublished: false };
    }
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else printHuman(result);
  }
} catch (error) {
  console.error(`Malto Flops error: ${error.message}`);
  process.exitCode = 1;
}
