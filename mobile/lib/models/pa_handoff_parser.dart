import 'dart:convert';

/// 消费级 App 安全 Handoff 条目（仅提取白名单 Deep-Link 与 HTTPS 网页兜底链接）。
class PaAppHandoffLink {
  const PaAppHandoffLink({
    required this.label,
    required this.deepLink,
    this.webUrl = '',
    this.scheme = '',
  });

  final String label;
  final String deepLink;
  final String webUrl;
  final String scheme;
}

const Map<String, String> kAllowedHandoffLabels = {
  'imeituan': '美团',
  'dianping': '大众点评',
  'eleme': '饿了么',
  'diditaxi': '滴滴出行',
  'amapuri': '高德地图',
  'baidumap': '百度地图',
  'ctrip': '携程',
  'taobao': '淘宝',
  'openapp.jdmobile': '京东',
  'pinduoduo': '拼多多',
  'alipays': '支付宝',
  'xhsdiscover': '小红书',
  'snssdk1128': '抖音',
  'bilibili': '哔哩哔哩',
  'zhihu': '知乎',
  'weixin': '微信',
  'uber': 'Uber',
  'doordash': 'DoorDash',
  'spotify': 'Spotify',
  'googlemaps': 'Google Maps',
  'equaxis': 'Equaxis',
};

final _deepLinkRe = RegExp(
  r'\b((?:imeituan|dianping|eleme|diditaxi|amapuri|baidumap|ctrip|taobao|openapp\.jdmobile|pinduoduo|alipays|xhsdiscover|snssdk1128|bilibili|zhihu|weixin|uber|doordash|spotify|googlemaps|equaxis):\/\/[^\s\]\)"<>]+)',
  caseSensitive: false,
);

/// 从助手回复、工具输出或收件箱正文中提取合法白名单 App Handoff 链接（自动去重）。
List<PaAppHandoffLink> extractAppHandoffLinks(String text) {
  if (text.trim().isEmpty) return const [];
  final out = <PaAppHandoffLink>[];
  final seen = <String>{};

  void tryAdd(String deepLink, {String webUrl = '', String customLabel = ''}) {
    final cleanDeep = deepLink.trim().replaceAll(RegExp(r'[.,;。，；]+$'), '');
    if (cleanDeep.isEmpty || seen.contains(cleanDeep)) return;
    final uri = Uri.tryParse(cleanDeep);
    final scheme = uri?.scheme.toLowerCase() ?? '';
    final appName = kAllowedHandoffLabels[scheme];
    if (appName == null) return;
    final cleanWeb = webUrl.trim().startsWith('https://') ? webUrl.trim() : '';
    seen.add(cleanDeep);
    out.add(PaAppHandoffLink(
      label: customLabel.trim().isNotEmpty ? customLabel.trim() : '打开 $appName',
      deepLink: cleanDeep,
      webUrl: cleanWeb,
      scheme: scheme,
    ));
  }

  // 1) 尝试解析结构化 ecosystem_app_handoff JSON 块（携带 appName / deepLink / webUrl）
  final trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      final decoded = jsonDecode(trimmed);
      if (decoded is Map) {
        final deep = decoded['deepLink']?.toString() ?? '';
        final web = decoded['webUrl']?.toString() ?? '';
        final name = decoded['appName']?.toString() ?? decoded['name']?.toString() ?? '';
        if (deep.isNotEmpty) {
          tryAdd(deep, webUrl: web, customLabel: name.isNotEmpty ? '打开 $name' : '');
        }
      }
    } catch (_) {
      // 非纯 JSON 文本继续走正则扫描
    }
  }

  // 2) 扫描正文中的白名单 Deep-Link URI
  for (final m in _deepLinkRe.allMatches(text)) {
    final raw = m.group(1) ?? '';
    if (raw.isNotEmpty) tryAdd(raw);
  }

  return out;
}
