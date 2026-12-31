// SPDX-License-Identifier: MPL-2.0
/**
 * QQ system face code table (protocol `faceId` ↔ current official name) and
 * the name/id lookup helpers built from it.
 *
 * ## Data provenance
 *
 * The id↔name mapping follows the QQNT client's emojiId convention as used by
 * NapCatQQ's `lib/face.js`. That upstream repository was archived on
 * 2026-11-12 (commit `105f38e`, "docs: ending") and its historical face.js is
 * no longer reachable, so the table is carried as factual data cross-checked
 * against real inbound samples: 21 observed
 * `<faceType=1,faceId="…",ext="base64({text})">` messages (0=惊讶, 3=发呆,
 * 5=流泪, 27=流汗, 124=好, 178=斜眼笑, 182=笑哭, 187=幽灵, …, plus
 * 481/489/496/498 which are not in the historical NapCat table) match this
 * table entry by entry. Only factual id/name data is carried; no upstream
 * code was copied. Names use the current QQNT wording (赞 not 强, 悠闲 not
 * 大兵); old names live in `QQ_FACE_ALIASES` and resolve to the same id.
 *
 * The ids are protocol faceIds, NOT panel order numbers. Do not "fix" a
 * name's id from memory — a wrong id makes the client drop the whole message.
 *
 * ## Image mapping (task 035)
 *
 * Face images are NOT shipped with Roost. `@roost/qq-face` exposes the
 * deterministic QFace path helper (`faceImageUrl` / `faceImageFileName` in
 * `planner.ts`): QFace's `emojiId` equals the protocol `faceId`, so
 * `assets/qq_emoji/<faceId>/png/<faceId>.png` can be derived from the id
 * without downloading an index. The pictures themselves belong to Tencent;
 * `@roost/qq-media` downloads them on demand to the user's own data directory
 * and never bundles binaries in the repository or release artifacts.
 */
export const QQ_FACE_TABLE: Readonly<Record<string, number>> = Object.freeze({
  "惊讶": 0,
  "撇嘴": 1,
  "色": 2,
  "发呆": 3,
  "得意": 4,
  "流泪": 5,
  "害羞": 6,
  "闭嘴": 7,
  "睡": 8,
  "大哭": 9,
  "尴尬": 10,
  "发怒": 11,
  "调皮": 12,
  "呲牙": 13,
  "微笑": 14,
  "难过": 15,
  "酷": 16,
  "抓狂": 18,
  "吐": 19,
  "偷笑": 20,
  "可爱": 21,
  "白眼": 22,
  "傲慢": 23,
  "饥饿": 24,
  "困": 25,
  "惊恐": 26,
  "流汗": 27,
  "憨笑": 28,
  "悠闲": 29,
  "奋斗": 30,
  "咒骂": 31,
  "疑问": 32,
  "嘘": 33,
  "晕": 34,
  "折磨": 35,
  "衰": 36,
  "骷髅": 37,
  "敲打": 38,
  "再见": 39,
  "发抖": 41,
  "爱情": 42,
  "跳跳": 43,
  "猪头": 46,
  "拥抱": 49,
  "蛋糕": 53,
  "闪电": 54,
  "炸弹": 55,
  "刀": 56,
  "足球": 57,
  "便便": 59,
  "咖啡": 60,
  "饭": 61,
  "玫瑰": 63,
  "凋谢": 64,
  "爱心": 66,
  "心碎": 67,
  "礼物": 69,
  "太阳": 74,
  "月亮": 75,
  "赞": 76,
  "踩": 77,
  "握手": 78,
  "胜利": 79,
  "飞吻": 85,
  "怄火": 86,
  "西瓜": 89,
  "冷汗": 96,
  "擦汗": 97,
  "抠鼻": 98,
  "鼓掌": 99,
  "糗大了": 100,
  "坏笑": 101,
  "左哼哼": 102,
  "右哼哼": 103,
  "哈欠": 104,
  "鄙视": 105,
  "委屈": 106,
  "快哭了": 107,
  "阴险": 108,
  "亲亲": 109,
  "吓": 110,
  "可怜": 111,
  "菜刀": 112,
  "啤酒": 113,
  "篮球": 114,
  "乒乓": 115,
  "示爱": 116,
  "瓢虫": 117,
  "抱拳": 118,
  "勾引": 119,
  "拳头": 120,
  "差劲": 121,
  "爱你": 122,
  "不": 123,
  "好": 124,
  "转圈": 125,
  "磕头": 126,
  "回头": 127,
  "跳绳": 128,
  "挥手": 129,
  "激动": 130,
  "街舞": 131,
  "献吻": 132,
  "左太极": 133,
  "右太极": 134,
  "双喜": 136,
  "鞭炮": 137,
  "灯笼": 138,
  "K歌": 140,
  "喝彩": 144,
  "祈祷": 145,
  "爆筋": 146,
  "棒棒糖": 147,
  "喝奶": 148,
  "飞机": 151,
  "钞票": 158,
  "药": 168,
  "手枪": 169,
  "茶": 171,
  "眨眼睛": 172,
  "泪奔": 173,
  "无奈": 174,
  "卖萌": 175,
  "小纠结": 176,
  "喷血": 177,
  "斜眼笑": 178,
  "惊喜": 180,
  "戳一戳": 181,
  "笑哭": 182,
  "我最美": 183,
  "河蟹": 184,
  "羊驼": 185,
  "幽灵": 187,
  "蛋": 188,
  "菊花": 190,
  "红包": 192,
  "大笑": 193,
  "不开心": 194,
  "冷漠": 197,
  "呃": 198,
  "好棒": 199,
  "拜托": 200,
  "点赞": 201,
  "无聊": 202,
  "托脸": 203,
  "吃": 204,
  "送花": 205,
  "害怕": 206,
  "花痴": 207,
  "小样儿": 208,
  "飙泪": 210,
  "我不看": 211,
  "托腮": 212,
  "啵啵": 214,
  "糊脸": 215,
  "拍头": 216,
  "扯一扯": 217,
  "舔一舔": 218,
  "蹭一蹭": 219,
  "拽炸天": 220,
  "顶呱呱": 221,
  "抱抱": 222,
  "暴击": 223,
  "开枪": 224,
  "撩一撩": 225,
  "拍桌": 226,
  "拍手": 227,
  "恭喜": 228,
  "干杯": 229,
  "嘲讽": 230,
  "哼": 231,
  "佛系": 232,
  "掐一掐": 233,
  "惊呆": 234,
  "颤抖": 235,
  "啃头": 236,
  "偷看": 237,
  "扇脸": 238,
  "原谅": 239,
  "喷脸": 240,
  "生日快乐": 241,
  "头撞击": 242,
  "甩头": 243,
  "扔狗": 244,
  "加油必胜": 245,
  "加油抱抱": 246,
  "口罩护体": 247,
  "搬砖中": 260,
  "忙到飞起": 261,
  "脑阔疼": 262,
  "沧桑": 263,
  "捂脸": 264,
  "辣眼睛": 265,
  "哦哟": 266,
  "头秃": 267,
  "问号脸": 268,
  "暗中观察": 269,
  "emm": 270,
  "吃瓜": 271,
  "呵呵哒": 272,
  "我酸了": 273,
  "太南了": 274,
  "辣椒酱": 276,
  "汪汪": 277,
  "汗": 278,
  "打脸": 279,
  "击掌": 280,
  "无眼笑": 281,
  "敬礼": 282,
  "狂笑": 283,
  "面无表情": 284,
  "摸鱼": 285,
  "魔鬼笑": 286,
  "哦": 287,
  "请": 288,
  "睁眼": 289,
  "敲开心": 290,
  "震惊": 291,
  "让我康康": 292,
  "摸锦鲤": 293,
  "期待": 294,
  "拿到红包": 295,
  "真好": 296,
  "拜谢": 297,
  "元宝": 298,
  "牛啊": 299,
  "胖三斤": 300,
  "好闪": 301,
  "左拜年": 302,
  "右拜年": 303,
  "红包包": 304,
  "右亲亲": 305,
  "牛气冲天": 306,
  "喵喵": 307,
  "求红包": 308,
  "谢红包": 309,
  "新年烟花": 310,
  "打call": 311,
  "变形": 312,
  "嗑到了": 313,
  "仔细分析": 314,
  "加油": 315,
  "我没事": 316,
  "菜汪": 317,
  "崇拜": 318,
  "比心": 319,
  "庆祝": 320,
  "老色痞": 321,
  "拒绝": 322,
  "嫌弃": 323,
  "吃糖": 324,
  "惊吓": 325,
  "生气": 326,
  "加一": 327,
  "错号": 328,
  "对号": 329,
  "完成": 330,
  "明白": 331,
  "举牌牌": 332,
  "烟花": 333,
  "虎虎生威": 334,
  "绿马护体": 335,
  "豹富": 336,
  "花朵脸": 337,
  "我想开了": 338,
  "舔屏": 339,
  "热化了": 340,
  "打招呼": 341,
  "酸Q": 342,
  "我方了": 343,
  "大怨种": 344,
  "红包多多": 345,
  "你真棒棒": 346,
  "大展宏兔": 347,
  "福萝卜": 348,
  "坚强": 349,
  "贴贴": 350,
  "敲敲": 351,
  "咦": 352,
  "尊嘟假嘟": 354,
  "耶": 355,
  "666": 356,
  "裂开": 357,
  "略略略": 395,
  "续标识": 424,
  "求放过": 425,
  "玩火": 426,
  "偷感": 427,
  "收到": 428,
  "灵蛇献瑞": 432,
  // Not in the historical NapCat table; recovered from real inbound traffic
  // (faceId + ext text cross-confirmed). Keep even if the upstream table
  // never adds them — dropping them degrades those faces to 【表情】.
  "学习": 481,
  "知识增加": 489,
  "阴晴圆缺": 496,
  "中!": 498,
});

/**
 * Old name -> current name for the same face id (not a synonym table):
 * `【表情: 强】` and `【表情: 赞】` must resolve to the same face.
 */
export const QQ_FACE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "大兵": "悠闲",
  "强": "赞",
  "弱": "踩",
  "NO": "不",
  "OK": "好",
  "骚扰": "戳一戳",
  // The real name of 498 uses a half-width exclamation mark which models
  // almost always type full-width.
  "中！": "中!",
});

/** Longest accepted face name (table lookup and canonical markup budget). */
export const QQ_FACE_NAME_MAX = 32;

const ID_BY_NAME = new Map<string, number>();
const NAME_BY_ID = new Map<number, string>();
for (const [name, id] of Object.entries(QQ_FACE_TABLE)) {
  ID_BY_NAME.set(name, id);
  if (!NAME_BY_ID.has(id)) NAME_BY_ID.set(id, name);
}
for (const [oldName, currentName] of Object.entries(QQ_FACE_ALIASES)) {
  const id = QQ_FACE_TABLE[currentName];
  if (id !== undefined) ID_BY_NAME.set(oldName, id);
}

function isUsableName(name: string): boolean {
  return name.length > 0 && name.length <= QQ_FACE_NAME_MAX;
}

/** Protocol faceId for a canonical or aliased name; undefined when unknown. */
export function faceIdByName(input: { name: string }): number | undefined {
  if (typeof input.name !== "string") return undefined;
  const trimmed = input.name.trim();
  if (!isUsableName(trimmed)) return undefined;
  return ID_BY_NAME.get(trimmed);
}

/** Primary name for a protocol faceId; undefined when unknown. */
export function faceNameById(input: { id: number }): string | undefined {
  return NAME_BY_ID.get(input.id);
}
