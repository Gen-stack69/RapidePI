// Picks the backend: Supabase when .env has keys, otherwise the local
// in-browser demo. Both expose the same functions.
import * as remote from "./remote.js";
import * as local from "./local.js";
import { state, emit } from "./state.js";

export * from "./state.js";
export const configured = remote.configured;
export const sb = remote.sb;

const B = configured ? remote : local;
export const {
  signOut,
  myShops,
  createShop,
  openShop,
  saveItem,
  deleteItem,
  adjust,
  writeOffLot,
  blockLot,
  unblockLot,
  createSale,
  voidSale,
  returnSale,
  history,
  holdDelivery,
  approveDelivery,
  importItems,
  createOrder,
  receiveLine,
  closeOrder,
  deleteOrder,
  setSetting,
  eraseAll,
  sync,
  openCached,
  myTill,
  registerTill,
  retireTill,
  saveLocation,
  retireLocation,
  moveStock,
  joinShop,
  savePack,
  deletePack,
  receivePack,
  setPackSize,
  setLotPrice,
  importSales,
  createInvite,
  cancelInvite,
  removeMember,
  setMemberRole,
  retryFailed,
  discardFailed,
  requestPayment,
  claimPayment,
  cancelPayment,
  adminPayments,
  adminErrors,
  reportError,
  approvePayment,
  rejectPayment,
  setBillingQr,
  proofUrl,
  setItemPhoto,
  photoSrc,
  changeLotExpiry,
  setLotBatch,
  setUndatedBatch,
  myPin,
  setMyPin,
  resetPin,
} = B;

// Back online: send what was done offline, then fetch a fresh copy.
addEventListener("online", () => {
  state.online = true;
  if (state.shop) sync().catch(() => {});
});
addEventListener("offline", () => {
  state.online = false;
  emit();
});
