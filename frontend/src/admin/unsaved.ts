"use client";
import { useEffect, useId } from "react";
const editors = new Set<string>();
let approvedDestination: string | null = null;
export const hasUnsavedAdminChanges = () => editors.size > 0;
export function useAdminUnsavedChanges(dirty: boolean) {
  const id = useId();
  useEffect(() => {
    if (dirty) editors.add(id); else editors.delete(id);
    return () => { editors.delete(id); };
  }, [dirty, id]);
}
export function navigateAdmin(hash: string): void {
  if (hash === window.location.hash) return;
  if (hasUnsavedAdminChanges() && !window.confirm("有未保存的修改，确定离开吗？")) return;
  approvedDestination = hash;
  window.location.hash = hash;
}
/** Back/forward and direct hashes share the same guard as explicit navigation. */
export function confirmAdminHistoryNavigation(hash: string): boolean {
  if (approvedDestination === hash) { approvedDestination = null; return true; }
  approvedDestination = null;
  return !hasUnsavedAdminChanges() || window.confirm("有未保存的修改，确定离开吗？");
}
