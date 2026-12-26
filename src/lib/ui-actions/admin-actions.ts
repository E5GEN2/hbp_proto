// Client-side mirror of @/lib/admin-actions (audit B-9): unwrapAction() turns
// the guarded {__actionError} return back into a thrown Error so
// try/catch → toast(e.message) call sites show the real message.
import * as S from '@/lib/admin-actions';
import { unwrapAction } from './unwrap';

export const markPaidAction = unwrapAction(S.markPaidAction);
export const initiateRefundAction = unwrapAction(S.initiateRefundAction);
export const completeRefundAction = unwrapAction(S.completeRefundAction);
export const cancelOrderAction = unwrapAction(S.cancelOrderAction);
export const closeWithoutRefundAction = unwrapAction(S.closeWithoutRefundAction);
export const declineRefundRequestAction = unwrapAction(S.declineRefundRequestAction);
export const suspendOrderAction = unwrapAction(S.suspendOrderAction);
export const resumeOrderAction = unwrapAction(S.resumeOrderAction);
export const endOrderNowAction = unwrapAction(S.endOrderNowAction);
export const extendOrderAction = unwrapAction(S.extendOrderAction);
export const setOrderRenewalDiscountAction = unwrapAction(S.setOrderRenewalDiscountAction);
export const assignProxyAction = unwrapAction(S.assignProxyAction);
export const listAssignCandidatesAction = unwrapAction(S.listAssignCandidatesAction);
export const markCredentialsDeliveredAction = unwrapAction(S.markCredentialsDeliveredAction);
export const markProxyFaultyAction = unwrapAction(S.markProxyFaultyAction);
export const releaseProxyAction = unwrapAction(S.releaseProxyAction);
export const returnProxyToPoolAction = unwrapAction(S.returnProxyToPoolAction);
export const confirmManualUpstreamResetAction = unwrapAction(S.confirmManualUpstreamResetAction);
export const retryUpstreamResetAction = unwrapAction(S.retryUpstreamResetAction);
export const checkProxyHealthAction = unwrapAction(S.checkProxyHealthAction);
export const runHealthCheckAllAction = unwrapAction(S.runHealthCheckAllAction);
export const replaceProxyAction = unwrapAction(S.replaceProxyAction);
export const markProxyHealthyAction = unwrapAction(S.markProxyHealthyAction);
export const setProxyMaintenanceAction = unwrapAction(S.setProxyMaintenanceAction);
export const bulkProxyAction = unwrapAction(S.bulkProxyAction);
export const togglePlanActiveAction = unwrapAction(S.togglePlanActiveAction);
export const createPlanAction = unwrapAction(S.createPlanAction);
export const updatePlanAction = unwrapAction(S.updatePlanAction);
export const deletePlanAction = unwrapAction(S.deletePlanAction);
export const createOrderAction = unwrapAction(S.createOrderAction);
export const createClientAction = unwrapAction(S.createClientAction);
export const updateClientAction = unwrapAction(S.updateClientAction);
export const setClientDiscountAction = unwrapAction(S.setClientDiscountAction);
export const setClientRiskAction = unwrapAction(S.setClientRiskAction);
export const registerProxiesAction = unwrapAction(S.registerProxiesAction);
export const updateProxyCredentialsAction = unwrapAction(S.updateProxyCredentialsAction);
export const deleteProxyAction = unwrapAction(S.deleteProxyAction);
export const addNoteAction = unwrapAction(S.addNoteAction);
export const adjustBalanceAction = unwrapAction(S.adjustBalanceAction);
export const blockClientAction = unwrapAction(S.blockClientAction);
export const unblockClientAction = unwrapAction(S.unblockClientAction);
