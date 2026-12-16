import type { DiffView } from "@/core/gen";

/**
 * Files a diff card lists open at first: one listing more (the one card of a command that changed
 * many files, tool `changes`) starts collapsed, so a checkout's thousand files draw nothing until
 * the card is opened.
 */
const OPEN_FILES_MAX = 20;

/** Whether a diff card starts open. */
export const diffOpensAtFirst = (v: DiffView): boolean => (v.files?.length ?? 0) <= OPEN_FILES_MAX;
