/**
 * 国内外消费级封闭 App 协同接入层（参考 Today AI / Meta Muse / 美团「小美」/ 荣耀 YOYO 真实工程路径）：
 *
 * 1. **移动端安全 Deep-Link / Android Intent Handoff**：严格白名单 Scheme，点击即拉起美团/点评/饿了么/滴滴/高德/淘宝/京东/12306/小红书/B站/Uber/Spotify 对应页面，零账号泄露、零风控；
 * 2. **桌面受控浏览器 Recipe**：为无公开下单 API 的消费级 Web App 提供结构化「检索 -> 比价 -> 加购」工作流蓝图；
 * 3. **硬性消费风控红线**：任何「下单 / 支付 / 提交订单 / 发私信 / 评论」动作强制要求人工审批 + 预算上限校验，严禁静默扣款或绕过验证码。
 */

export const ALLOWED_HANDOFF_SCHEMES = Object.freeze(
  new Set([
    "imeituan",
    "dianping",
    "eleme",
    "androidamap",
    "iosamap",
    "baidumap",
    "diditaxi",
    "taobao",
    "openapp.jdmobile",
    "pinduoduo",
    "ctrip",
    "xhsdiscover",
    "bilibili",
    "orpheus",
    "weread",
    "alipays",
    "weixin",
    "feishu",
    "dingtalk",
    "uber",
    "spotify",
    "https"
  ])
);

const HIGH_RISK_ACTIONS = new Set([
  "checkout",
  "pay",
  "place_order",
  "submit_order",
  "book",
  "transfer",
  "post_comment",
  "send_dm"
]);

export const CONSUMER_APP_HANDOFF_SPECS = Object.freeze({
  // --- 国内生活、出行、电商、内容 ---
  meituan: {
    id: "meituan",
    name: "美团（外卖 / 团购 / 酒店 / 闪购）",
    region: "cn",
    category: "local_life",
    androidPackage: "com.sankuai.meituan",
    buildLinks: ({ query = "", subAction = "search" }) => {
      const q = encodeURIComponent(query);
      if (subAction === "waimai") {
        return {
          deepLink: `imeituan://www.meituan.com/takeout/search?keyword=${q}`,
          webUrl: `https://h5.waimai.meituan.com/waimai/mindex/home`
        };
      }
      return {
        deepLink: `imeituan://www.meituan.com/search?q=${q}`,
        webUrl: `https://www.meituan.com/`
      };
    },
    browserRecipe: ["打开美团网页或移动端 Handoff 链接", "按预算/评分/配送时长筛选对比", "如需下单须停在结算页交由用户本人核对并完成支付"]
  },
  dianping: {
    id: "dianping",
    name: "大众点评（探店 / 榜单 / 排队）",
    region: "cn",
    category: "local_life",
    androidPackage: "com.dianping.v1",
    buildLinks: ({ query = "" }) => ({
      deepLink: `dianping://searchshoplist?keyword=${encodeURIComponent(query)}`,
      webUrl: `https://www.dianping.com/search/keyword/1/0_${encodeURIComponent(query)}`
    }),
    browserRecipe: ["检索目标商圈高分门店与真实评价", "汇总人均消费、推荐菜与营业时间"]
  },
  eleme: {
    id: "eleme",
    name: "饿了么 / 淘宝闪购",
    region: "cn",
    category: "local_life",
    androidPackage: "me.ele",
    buildLinks: ({ query = "" }) => ({
      deepLink: `eleme://search?keyword=${encodeURIComponent(query)}`,
      webUrl: "https://h5.ele.me/"
    }),
    browserRecipe: ["检索同城外卖商家与满减方案", "下单支付前必须移交用户确认"]
  },
  amap: {
    id: "amap",
    name: "高德地图（导航 / 周边 / 打车）",
    region: "cn",
    category: "travel",
    androidPackage: "com.autonavi.minimap",
    buildLinks: ({ query = "", destination = "" }) => ({
      deepLink: destination
        ? `androidamap://route/plan/?sourceApplication=equaxis&dname=${encodeURIComponent(destination)}&dev=0&t=0`
        : `androidamap://poi?sourceApplication=equaxis&keywords=${encodeURIComponent(query)}`,
      webUrl: `https://ditu.amap.com/search?query=${encodeURIComponent(destination || query)}`
    }),
    browserRecipe: ["优先调用官方高德 API/MCP 获取结构化 POI、路况与耗时，再生成一键导航深链"]
  },
  baidu_maps: {
    id: "baidu_maps",
    name: "百度地图",
    region: "cn",
    category: "travel",
    androidPackage: "com.baidu.BaiduMap",
    buildLinks: ({ query = "" }) => ({
      deepLink: `baidumap://map/place/search?query=${encodeURIComponent(query)}&src=equaxis`,
      webUrl: `https://map.baidu.com/search/${encodeURIComponent(query)}`
    }),
    browserRecipe: ["检索路线与周边地点"]
  },
  didi: {
    id: "didi",
    name: "滴滴出行（打车）",
    region: "cn",
    category: "travel",
    androidPackage: "com.sdu.didi.psnger",
    buildLinks: ({ destination = "" }) => ({
      deepLink: `diditaxi://call?to_name=${encodeURIComponent(destination)}`,
      webUrl: "https://common.diditaxi.com.cn/"
    }),
    browserRecipe: ["打开滴滴并预填目的地，叫车下单由用户本人点击确认"]
  },
  railway_12306: {
    id: "railway_12306",
    name: "铁路 12306（高铁 / 动车余票）",
    region: "cn",
    category: "travel",
    androidPackage: "com.MobileTicket",
    buildLinks: ({ query = "" }) => ({
      deepLink: `https://kyfw.12306.cn/otn/leftTicket/init`,
      webUrl: `https://kyfw.12306.cn/otn/leftTicket/init?q=${encodeURIComponent(query)}`
    }),
    browserRecipe: ["查询车次、历时、二等/一等座余票并汇总对比", "购票与支付强制交由用户完成"]
  },
  ctrip: {
    id: "ctrip",
    name: "携程旅行（机票 / 酒店）",
    region: "cn",
    category: "travel",
    androidPackage: "ctrip.android.view",
    buildLinks: ({ query = "" }) => ({
      deepLink: `ctrip://wireless/search?keyword=${encodeURIComponent(query)}`,
      webUrl: `https://www.ctrip.com/`
    }),
    browserRecipe: ["比价航班/酒店并汇总退改规则，预订支付前强制人工确认"]
  },
  taobao: {
    id: "taobao",
    name: "淘宝 / 天猫",
    region: "cn",
    category: "shopping",
    androidPackage: "com.taobao.taobao",
    buildLinks: ({ query = "" }) => ({
      deepLink: `taobao://s.taobao.com/search?q=${encodeURIComponent(query)}`,
      webUrl: `https://s.taobao.com/search?q=${encodeURIComponent(query)}`
    }),
    browserRecipe: ["搜索比价与筛选销量/好评，禁止自动结算付款"]
  },
  jd: {
    id: "jd",
    name: "京东商城",
    region: "cn",
    category: "shopping",
    androidPackage: "com.jingdong.app.mall",
    buildLinks: ({ query = "" }) => ({
      deepLink: `openapp.jdmobile://virtual?params=${encodeURIComponent(JSON.stringify({ category: "jump", des: "productList", keyWord: query }))}`,
      webUrl: `https://search.jd.com/Search?keyword=${encodeURIComponent(query)}`
    }),
    browserRecipe: ["检索京东自营商品价格、配送时效与优惠券，结算由用户本人确认"]
  },
  pdd: {
    id: "pdd",
    name: "拼多多",
    region: "cn",
    category: "shopping",
    androidPackage: "com.xunmeng.pinduoduo",
    buildLinks: ({ query = "" }) => ({
      deepLink: `pinduoduo://com.xunmeng.pinduoduo/search_result.html?search_key=${encodeURIComponent(query)}`,
      webUrl: "https://mobile.yangkeduo.com/"
    }),
    browserRecipe: ["比价百亿补贴商品，支付由用户本人完成"]
  },
  alipay: {
    id: "alipay",
    name: "支付宝（出行码 / 生活缴费）",
    region: "cn",
    category: "finance",
    androidPackage: "com.eg.android.AlipayGphone",
    buildLinks: ({ subAction = "home" }) => ({
      deepLink: subAction === "scan" ? "alipays://platformapi/startapp?saId=10000007" : "alipays://platformapi/startapp?appId=20000001",
      webUrl: "https://www.alipay.com/"
    }),
    browserRecipe: ["仅拉起指定快捷入口，严禁自动转账或免密扣款"]
  },
  xiaohongshu: {
    id: "xiaohongshu",
    name: "小红书（攻略 / 种草 / 避坑）",
    region: "cn",
    category: "content",
    androidPackage: "com.xingin.xhs",
    buildLinks: ({ query = "" }) => ({
      deepLink: `xhsdiscover://search/result?keyword=${encodeURIComponent(query)}`,
      webUrl: `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(query)}`
    }),
    browserRecipe: ["检索攻略笔记并提炼结构化清单，发布/评论需人工审批"]
  },
  bilibili: {
    id: "bilibili",
    name: "哔哩哔哩 Bilibili",
    region: "cn",
    category: "content",
    androidPackage: "tv.danmaku.bili",
    buildLinks: ({ query = "" }) => ({
      deepLink: `bilibili://search?keyword=${encodeURIComponent(query)}`,
      webUrl: `https://search.bilibili.com/all?keyword=${encodeURIComponent(query)}`
    }),
    browserRecipe: ["检索课程/评测视频并提取字幕要点"]
  },
  netease_music: {
    id: "netease_music",
    name: "网易云音乐",
    region: "cn",
    category: "media",
    androidPackage: "com.netease.cloudmusic",
    buildLinks: ({ query = "" }) => ({
      deepLink: `orpheus://search?keyword=${encodeURIComponent(query)}`,
      webUrl: `https://music.163.com/#/search/m/?s=${encodeURIComponent(query)}`
    }),
    browserRecipe: ["直达歌曲或歌单搜索页"]
  },
  weread: {
    id: "weread",
    name: "微信读书",
    region: "cn",
    category: "content",
    androidPackage: "com.tencent.weread",
    buildLinks: ({ query = "" }) => ({
      deepLink: `weread://search?keyword=${encodeURIComponent(query)}`,
      webUrl: `https://weread.qq.com/web/search/books?keyword=${encodeURIComponent(query)}`
    }),
    browserRecipe: ["检索书摘与笔记并同步入 Obsidian/本地知识库"]
  },
  // --- 海外生活、出行、电商、媒体 ---
  uber: {
    id: "uber",
    name: "Uber (Ride & Eats)",
    region: "global",
    category: "travel",
    androidPackage: "com.ubercab",
    buildLinks: ({ destination = "" }) => ({
      deepLink: `uber://?action=setPickup&dropoff[nickname]=${encodeURIComponent(destination)}`,
      webUrl: "https://m.uber.com/"
    }),
    browserRecipe: ["预填目的地并拉起 Uber，行程下单与支付由用户确认"]
  },
  google_maps: {
    id: "google_maps",
    name: "Google Maps",
    region: "global",
    category: "travel",
    androidPackage: "com.google.android.apps.maps",
    buildLinks: ({ query = "", destination = "" }) => ({
      deepLink: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(destination || query)}`,
      webUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(destination || query)}`
    }),
    browserRecipe: ["搜索地点评分、营业时间与路线"]
  },
  spotify: {
    id: "spotify",
    name: "Spotify",
    region: "global",
    category: "media",
    androidPackage: "com.spotify.music",
    buildLinks: ({ query = "" }) => ({
      deepLink: `spotify:search:${encodeURIComponent(query)}`,
      webUrl: `https://open.spotify.com/search/${encodeURIComponent(query)}`
    }),
    browserRecipe: ["直达 Spotify 播放列表或曲目"]
  },
  opentable: {
    id: "opentable",
    name: "OpenTable (Restaurant Booking)",
    region: "global",
    category: "local_life",
    androidPackage: "com.opentable",
    buildLinks: ({ query = "" }) => ({
      deepLink: `https://www.opentable.com/s?term=${encodeURIComponent(query)}`,
      webUrl: `https://www.opentable.com/s?term=${encodeURIComponent(query)}`
    }),
    browserRecipe: ["查询空位与餐厅评分，预订确认需人工批准"]
  },
  amazon: {
    id: "amazon",
    name: "Amazon Shopping",
    region: "global",
    category: "shopping",
    androidPackage: "com.amazon.mShop.android.shopping",
    buildLinks: ({ query = "" }) => ({
      deepLink: `https://www.amazon.com/s?k=${encodeURIComponent(query)}`,
      webUrl: `https://www.amazon.com/s?k=${encodeURIComponent(query)}`
    }),
    browserRecipe: ["检索商品与评论汇总，严禁自动下单支付"]
  },
  airbnb: {
    id: "airbnb",
    name: "Airbnb",
    region: "global",
    category: "travel",
    androidPackage: "com.airbnb.android",
    buildLinks: ({ query = "" }) => ({
      deepLink: `https://www.airbnb.com/s/${encodeURIComponent(query)}/homes`,
      webUrl: `https://www.airbnb.com/s/${encodeURIComponent(query)}/homes`
    }),
    browserRecipe: ["对比房源位置与评价，预订支付需人工确认"]
  }
});

/** 严格校验 Handoff URL 仅使用白名单 Scheme 且不含控制字符/脚本注入。 */
export function validateHandoffUrl(rawUrl) {
  const str = String(rawUrl ?? "").trim();
  if (!str || str.length > 2048 || /[\r\n\0]/.test(str)) {
    return { ok: false, error: "Invalid handoff URL format" };
  }
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(str);
  if (!schemeMatch) return { ok: false, error: "Missing URL scheme" };
  const scheme = schemeMatch[1].toLowerCase();
  if (!ALLOWED_HANDOFF_SCHEMES.has(scheme)) {
    return { ok: false, error: `Disallowed handoff URL scheme: ${scheme}` };
  }
  return { ok: true, scheme, url: str };
}

/**
 * 构造消费级 App 的安全 Handoff 卡片与受控浏览器执行蓝图：
 * - 任何下单/支付/转账动作一律强制标记 `requiresHumanApproval: true` 并校验单笔预算上限；
 * - 绝不尝试自动支付、绝不尝试绕过验证码或平台风控。
 */
export function buildConsumerAppHandoff({
  appId,
  action = "search",
  query = "",
  destination = "",
  subAction = "search",
  estimatedAmountCny = null,
  maxBudgetCny = 500
} = {}) {
  const cleanId = String(appId ?? "").trim().toLowerCase();
  const spec = CONSUMER_APP_HANDOFF_SPECS[cleanId];
  if (!spec) {
    return { ok: false, error: `Unknown consumer app "${cleanId}". Supported: ${Object.keys(CONSUMER_APP_HANDOFF_SPECS).join(", ")}` };
  }

  const cleanAction = String(action ?? "search").trim().toLowerCase();
  const isHighRisk = HIGH_RISK_ACTIONS.has(cleanAction);
  const amount = estimatedAmountCny !== null && estimatedAmountCny !== undefined ? Number(estimatedAmountCny) : null;
  const budgetCap = Math.max(0, Number(maxBudgetCny) || 0);
  const exceedsBudget = amount !== null && Number.isFinite(amount) && budgetCap > 0 && amount > budgetCap;

  if (exceedsBudget) {
    return {
      ok: false,
      blockedByBudget: true,
      error: `预估金额 ¥${amount} 超过单次消费风控上限 ¥${budgetCap}，已拦截并请用户本人确认调整预算。`
    };
  }

  const links = spec.buildLinks({ query: String(query ?? ""), destination: String(destination ?? ""), subAction });
  const deepCheck = validateHandoffUrl(links.deepLink);
  const webCheck = validateHandoffUrl(links.webUrl);
  if (!deepCheck.ok || !webCheck.ok) {
    return { ok: false, error: deepCheck.error || webCheck.error };
  }

  return {
    ok: true,
    appId: spec.id,
    name: spec.name,
    region: spec.region,
    category: spec.category,
    androidPackage: spec.androidPackage,
    action: cleanAction,
    deepLink: deepCheck.url,
    webUrl: webCheck.url,
    requiresHumanApproval: isHighRisk,
    paymentGuard: {
      autonomousPaymentAllowed: false,
      captchaBypassAllowed: false,
      maxBudgetCny: budgetCap,
      ...(amount !== null && Number.isFinite(amount) ? { estimatedAmountCny: amount } : {})
    },
    browserRecipe: spec.browserRecipe
  };
}
