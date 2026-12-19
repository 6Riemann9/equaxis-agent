import type { TerminalPrefs } from "../../lib/terminal-helpers";
import type { TerminalTabItem } from "../../store/useDesktopStore";

export interface TerminalSearchResults {
  resultIndex: number;
  resultCount: number;
}

export interface TerminalSurfaceHandlers {
  clear: () => void;
  selectAll: () => void;
  copySelection: (overrideText?: string) => Promise<boolean>;
  paste: () => Promise<void>;
  focus: () => void;
  findNext: (query: string, opts?: { caseSensitive?: boolean; incremental?: boolean }) => void;
  findPrevious: (query: string, opts?: { caseSensitive?: boolean }) => void;
  clearSearch: () => void;
}

export interface TerminalContextMenuOpenPayload {
  tabId: string;
  clientX: number;
  clientY: number;
  hasSelection: boolean;
  selectedText: string;
}

export interface TerminalContextMenuState {
  tabId: string;
  left: number;
  top: number;
  hasSelection: boolean;
  selectedText: string;
}

export interface TerminalSurfaceProps {
  tab: TerminalTabItem;
  active: boolean;
  paneVisible: boolean;
  compact?: boolean;
  prefs: TerminalPrefs;
  registerSurfaceHandlers: (tabId: string, handlers: TerminalSurfaceHandlers) => void;
  unregisterSurfaceHandlers: (tabId: string, handlers: TerminalSurfaceHandlers) => void;
  onCopied: () => void;
  onOpenContextMenu: (payload: TerminalContextMenuOpenPayload) => void;
  onOpenSearch: () => void;
  onSearchResultsChange: (tabId: string, result: TerminalSearchResults) => void;
}
