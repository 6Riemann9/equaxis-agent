import { useCallback, useMemo, useRef, useState } from "react";
import { selectByLocale } from "../../lib/i18n";
import {
  BUILTIN_MCP_APP_SAMPLES,
  MCP_APP_ALLOWED_MIME_TYPES,
  validateMcpAppResource,
  type McpAppBridgeMessage,
  type McpAppResourceInput
} from "../../lib/mcp-apps";
import {
  DEFAULT_CUSTOM_MCP_HTML,
  type McpAppSourceKind,
  type McpBridgeEventEntry
} from "./preview-constants";

/**
 * 管理 MCP App 沙箱模式的示例/自定义资源配置、输入校验与桥接事件流状态
 */
export function useMcpAppPreviewState(options: {
  locale: "zh" | "en";
  mcpSourceKind: McpAppSourceKind;
  onSelectCustomSource: () => void;
}) {
  const { locale, mcpSourceKind, onSelectCustomSource } = options;

  const [selectedSampleId, setSelectedSampleId] = useState<string>(
    BUILTIN_MCP_APP_SAMPLES[0]?.id ?? "runtime-metrics"
  );
  const [customUri, setCustomUri] = useState("ui://custom/playground");
  const [customMimeChoice, setCustomMimeChoice] = useState<string>("text/html+mcp");
  const [customMimeText, setCustomMimeText] = useState("text/html+mcp");
  const [customHtml, setCustomHtml] = useState(DEFAULT_CUSTOM_MCP_HTML);
  const [appliedCustomResource, setAppliedCustomResource] = useState<McpAppResourceInput>({
    uri: "ui://custom/playground",
    mimeType: "text/html+mcp",
    html: DEFAULT_CUSTOM_MCP_HTML,
    title: "Custom MCP App"
  });
  const [customEditorExpanded, setCustomEditorExpanded] = useState(true);
  const [showMcpEvents, setShowMcpEvents] = useState(true);
  const [mcpEvents, setMcpEvents] = useState<McpBridgeEventEntry[]>([]);
  const mcpEventSeqRef = useRef(0);

  const activeSample = useMemo(
    () =>
      BUILTIN_MCP_APP_SAMPLES.find((item) => item.id === selectedSampleId) ??
      BUILTIN_MCP_APP_SAMPLES[0],
    [selectedSampleId]
  );

  const effectiveCustomMime =
    customMimeChoice === "__custom__" ? customMimeText.trim() : customMimeChoice;

  const draftCustomResource = useMemo<McpAppResourceInput>(
    () => ({
      uri: customUri.trim(),
      mimeType: effectiveCustomMime,
      html: customHtml,
      title: "Custom MCP App"
    }),
    [customUri, effectiveCustomMime, customHtml]
  );

  const draftCustomValidation = useMemo(
    () => validateMcpAppResource(draftCustomResource),
    [draftCustomResource]
  );

  const activeMcpResource = useMemo<McpAppResourceInput>(() => {
    if (mcpSourceKind === "sample") {
      return {
        uri: activeSample.uri,
        mimeType: activeSample.mimeType,
        html: activeSample.html,
        title: selectByLocale(locale, activeSample.titleZh, activeSample.title)
      };
    }
    return appliedCustomResource;
  }, [mcpSourceKind, activeSample, appliedCustomResource, locale]);

  const handleMcpBridgeMessage = useCallback((message: McpAppBridgeMessage) => {
    mcpEventSeqRef.current += 1;
    const entry: McpBridgeEventEntry = {
      id: `mcp-ev-${Date.now()}-${mcpEventSeqRef.current}`,
      timestamp: Date.now(),
      message
    };
    setMcpEvents((prev) => [entry, ...prev].slice(0, 80));
  }, []);

  const handleApplyCustomMcpResource = useCallback(
    (e?: React.FormEvent) => {
      if (e) e.preventDefault();
      setAppliedCustomResource({
        uri: customUri.trim(),
        mimeType: effectiveCustomMime,
        html: customHtml,
        title: "Custom MCP App"
      });
      onSelectCustomSource();
    },
    [customUri, effectiveCustomMime, customHtml, onSelectCustomSource]
  );

  const handleCloneSampleToCustom = useCallback(() => {
    setCustomUri(activeSample.uri);
    setCustomMimeChoice(activeSample.mimeType);
    setCustomMimeText(activeSample.mimeType);
    setCustomHtml(activeSample.html);
    setAppliedCustomResource({
      uri: activeSample.uri,
      mimeType: activeSample.mimeType,
      html: activeSample.html,
      title: selectByLocale(locale, activeSample.titleZh, activeSample.title)
    });
    onSelectCustomSource();
    setCustomEditorExpanded(true);
  }, [activeSample, locale, onSelectCustomSource]);

  const applyNormalizedExternalMcpApp = useCallback(
    (normalizedResource: McpAppResourceInput) => {
      setCustomUri(normalizedResource.uri);
      if ((MCP_APP_ALLOWED_MIME_TYPES as readonly string[]).includes(normalizedResource.mimeType)) {
        setCustomMimeChoice(normalizedResource.mimeType);
        setCustomMimeText(normalizedResource.mimeType);
      } else {
        setCustomMimeChoice("__custom__");
        setCustomMimeText(normalizedResource.mimeType);
      }
      setCustomHtml(normalizedResource.html);
      setAppliedCustomResource({
        ...normalizedResource,
        title: normalizedResource.title || "Custom MCP App"
      });
      setCustomEditorExpanded(false);
    },
    []
  );

  const clearMcpEvents = useCallback(() => setMcpEvents([]), []);

  return {
    selectedSampleId,
    setSelectedSampleId,
    customUri,
    setCustomUri,
    customMimeChoice,
    setCustomMimeChoice,
    customMimeText,
    setCustomMimeText,
    customHtml,
    setCustomHtml,
    customEditorExpanded,
    setCustomEditorExpanded,
    showMcpEvents,
    setShowMcpEvents,
    mcpEvents,
    clearMcpEvents,
    activeSample,
    draftCustomValidation,
    activeMcpResource,
    handleMcpBridgeMessage,
    handleApplyCustomMcpResource,
    handleCloneSampleToCustom,
    applyNormalizedExternalMcpApp
  };
}
