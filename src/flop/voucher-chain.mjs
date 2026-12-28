import { queryAllVoucherTypes } from './vouchers.mjs';

const nameOf = value => value?.toString?.() ?? String(value ?? '');

/** Inspect finalized runtime metadata only. Candidate names are evidence, not an asset binding. */
export async function inspectVoucherMetadata(api, { address = '', observedAt = new Date() } = {}) {
  if (!api?.rpc?.chain?.getFinalizedHead || typeof api.at !== 'function') throw new TypeError('A connected read-only Polkadot API is required.');
  const finalizedHash = await api.rpc.chain.getFinalizedHead();
  const view = await api.at(finalizedHash);
  const metadata = api.runtimeMetadata?.asLatest ?? api.runtimeMetadata?.latest ?? view.runtimeMetadata?.asLatest;
  if (!metadata?.pallets) return { status: 'unavailable', address: address || null, balanceRaw: null, history: null, finalizedBlockHash: nameOf(finalizedHash), observedAt: new Date(observedAt).toISOString(), assetIdentity: { status: 'unavailable', value: null }, balanceStorage: { status: 'unavailable', value: null }, historyEvents: { status: 'unavailable', value: null }, candidates: [], reason: 'Runtime metadata pallet list is unavailable.' };
  const candidates = [];
  for (const pallet of metadata.pallets) {
    const palletName = nameOf(pallet.name);
    const storage = pallet.storage?.isSome ? pallet.storage.unwrap().items : pallet.storage?.items ?? [];
    const eventType = pallet.events?.isSome ? pallet.events.unwrap().type : pallet.events?.type;
    let events = [];
    try { events = api.registry?.lookup?.getTypeDef?.(eventType)?.sub ?? []; } catch { /* metadata can omit an event lookup */ }
    const storageNames = Array.from(storage ?? [], item => nameOf(item.name));
    const eventNames = Array.from(events ?? [], item => nameOf(item.name));
    const matchingStorage = storageNames.filter(name => /voucher/i.test(`${palletName}.${name}`));
    const matchingEvents = eventNames.filter(name => /voucher/i.test(`${palletName}.${name}`));
    if (matchingStorage.length || matchingEvents.length || /voucher/i.test(palletName)) candidates.push({ pallet: palletName, storage: matchingStorage, events: matchingEvents });
  }
  return {
    status: 'unavailable', address: address || null, balanceRaw: null, history: null,
    finalizedBlockHash: nameOf(finalizedHash), observedAt: new Date(observedAt).toISOString(), candidates,
    assetIdentity: { status: 'unavailable', value: null },
    balanceStorage: { status: candidates.length ? 'candidate' : 'unavailable', value: candidates.flatMap(item => item.storage.map(storage => `${item.pallet}.${storage}`)) },
    historyEvents: { status: candidates.some(item => item.events.length) ? 'candidate' : 'unavailable', value: candidates.flatMap(item => item.events.map(event => `${item.pallet}.${event}`)) },
    reason: candidates.length
      ? 'Voucher-related metadata names were found, but no authoritative Agent instrument-to-storage binding is documented; candidate names are not queried as a balance.'
      : 'No voucher-named pallet, storage item, or event was found in finalized runtime metadata. No asset ID or storage key was inferred.'
  };
}

/**
 * Combined read-only voucher portfolio inspection covering finalized runtime
 * metadata candidates plus independent tracking for Agent, MinerInferenceFee,
 * and MinerBlockReward voucher types.
 */
export async function inspectVoucherPortfolioMetadata(api, {
  address = '',
  miner = '',
  providers = {},
  observedAt = new Date()
} = {}) {
  const metadata = await inspectVoucherMetadata(api, { address, observedAt });
  const portfolio = await queryAllVoucherTypes({
    address,
    miner,
    api,
    providers,
    now: () => new Date(observedAt)
  });
  return Object.freeze({
    ...metadata,
    vouchers: portfolio.vouchers,
    summary: portfolio.summary,
    readOnly: true,
    signingAttempted: false,
    transactionSubmitted: false
  });
}
