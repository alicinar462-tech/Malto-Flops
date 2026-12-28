import { assertSessionKeyBytes } from './sdk-compat.mjs';
import { canonicalHttps } from './endpoint-proof.mjs';

const HASH = /^0x[\da-fA-F]{64}$/;

export async function validateSignedOfferAtFinality({ api, sdk, signed, miner, modelHash, precision, maxFlop }) {
  const compute = sdk?.computeChannel;
  if (!api || typeof compute?.sessionOfferMessage !== 'function' || typeof compute?.verify !== 'function' || typeof compute?.newSessionOfferFeeProfile !== 'function') throw new Error('Installed SDK does not expose all signed-offer verification APIs.');
  if (!signed?.offer || !(signed.minerSignature instanceof Uint8Array)) throw new Error('Malformed signed offer.');
  await compute.ready();
  const finalizedHash = await api.rpc.chain.getFinalizedHead();
  const header = await api.rpc.chain.getHeader(finalizedHash);
  const finalizedBlock = BigInt(header.number.toString());
  const offer = signed.offer;
  assertSessionKeyBytes(offer.enclaveKey, 'offer.enclaveKey');
  const same = compute.sameSessionAccount;
  if (offer.forward || !same(offer.miner, miner)) throw new Error('Offer is not a direct offer for the selected miner.');
  if (!(offer.modelHash instanceof Uint8Array) || !offer.modelHash.every((byte, index) => byte === modelHash[index]) || offer.precision !== precision) throw new Error('Offer model hash or precision changed.');
  if (offer.expiry <= finalizedBlock) throw new Error('Signed offer is expired at the finalized head.');
  if (offer.minEscrow > maxFlop) throw new Error('Offer minimum escrow exceeds the proposed escrow.');
  const at = await api.at(finalizedHash);
  const expectedProfile = await compute.newSessionOfferFeeProfile(at);
  if (offer.feeProfile !== expectedProfile) throw new Error('Offer fee profile differs from the finalized runtime profile.');
  const publicKey = typeof offer.miner === 'string' ? (await import('@polkadot/util-crypto')).decodeAddress(offer.miner) : offer.miner;
  if (!compute.verify(publicKey, compute.sessionOfferMessage(api.genesisHash.toU8a(), offer), signed.minerSignature)) throw new Error('Miner offer signature no longer verifies.');
  const nonce = await at.query.computeChannel.usedOfferNonces(miner, offer.nonce);
  if (nonce.isSome !== false) throw new Error('Signed offer nonce is already used or could not be proven unused.');
  return Object.freeze({ finalizedBlock: finalizedBlock.toString(), finalizedHash: finalizedHash.toString(), nonce: String(offer.nonce), verified: true });
}

export async function discoverMinerOffers({ api, miner, modelHash, precision, maxFlop, indexerUrl = 'https://mailbox.testnet.flop.network' }, sdk) {
  if (!api) throw new TypeError('A connected read-only FLOP API is required.');
  if (typeof miner !== 'string' || !miner.trim()) throw new Error('FLOP_MINER must be configured with a miner account address.');
  if (typeof modelHash !== 'string' || !HASH.test(modelHash)) throw new Error('FLOP_MODEL_HASH must be a 32-byte 0x-prefixed model hash.');
  if (!Number.isSafeInteger(precision) || precision < 0 || precision > 5) throw new Error('FLOP_MODEL_PRECISION must be an integer from 0 to 5.');
  if (typeof maxFlop !== 'bigint' || maxFlop <= 0n) throw new Error('A positive raw FLOP offer ceiling is required.');
  const list = sdk?.listDirectSessionOffers;
  const profileFn = sdk?.getFlopNetworkProfile;
  if (typeof list !== 'function' || typeof profileFn !== 'function') throw new Error('Installed FLOP SDK does not expose the verified direct-offer APIs.');
  profileFn('testnet'); // Force SDK validation that the requested network profile exists.
  if (!canonicalHttps(indexerUrl)) throw new Error('Offer source must be a canonical HTTPS origin URL.');
  const result = await list({ api, indexerUrl, miner, modelHash: Uint8Array.from(Buffer.from(modelHash.slice(2), 'hex')), precision, maxFlop });
  if (!result || !Array.isArray(result.offers)) throw new Error('FLOP SDK returned an invalid miner-offer response.');
  const offers = result.offers.filter(item => item?.offer && item.offer.miner && typeof item.offer.minEscrow === 'bigint' && item.minerSignature instanceof Uint8Array);
  return Object.freeze({ ...result, offers });
}

export function compareOffers(offers, agentAddress, sameAccount) {
  if (!Array.isArray(offers)) throw new TypeError('Verified offers must be an array.');
  if (typeof sameAccount !== 'function') throw new TypeError('SDK sameSessionAccount verifier is required.');
  return offers.filter(item => item?.offer && typeof item.offer.minEscrow === 'bigint' && item.offer.minEscrow >= 0n && item.offer.miner && item.minerSignature instanceof Uint8Array)
    .filter(({ offer }) => !sameAccount(agentAddress, offer.miner));
}

/** Return a guard for the exact signed row inspected by preflight. */
export function createPinnedOfferGuard(pinned) {
  if (!pinned?.offer || !(pinned.minerSignature instanceof Uint8Array)) throw new TypeError('A verified signed offer is required for pinning.');
  assertSessionKeyBytes(pinned.offer.enclaveKey, 'pinned.offer.enclaveKey');
  return async (method, args) => {
    if (!['openChannelWithOffer', 'openChannelWithProfiledOffer'].includes(method)) throw new Error('Refusing any channel opening other than the pinned signed-offer call.');
    const signature = args?.[1];
    if (!(signature instanceof Uint8Array) || signature.length !== pinned.minerSignature.length || !signature.every((byte, index) => byte === pinned.minerSignature[index])) throw new Error('Signed miner offer changed after preflight; refusing to select a different offer.');
    return true;
  };
}
