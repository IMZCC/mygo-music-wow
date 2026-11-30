// Wow 配置、请求和能力检查
const REQUEST_TIMEOUT_MS = 12000;
const STATUS_TTL_MS = 60000;
const OPTIONAL_BROWSE_ROUTES = new Set(["track/daily", "track/roam", "toplist/list", "playlist/category"]);

let cachedStatus;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function config() {
  const address = (host.setting("wowUrl") || "").trim();
  let url;
  try {
    url = new URL(address);
  } catch {
    throw fail("setup", "请在插件设置中填写完整的 Wow 服务地址，例如 https://wow.example.com。");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw fail("setup", "Wow 服务地址须为 HTTP(S) 地址，且不含账号、查询参数或片段。");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/v1") ? `${path}/` : `${path}/v1/`;
  const key = (host.setting("apiKey") || "").trim();
  if (!key) throw fail("setup", "请在插件设置中填写并保存 Wow API 密钥。");
  return { base: url.href, key };
}

function checkCode(code, path) {
  if (code === 200) return;
  if (code === 401 || code === 403) {
    throw fail("setup", "Wow Origin 拒绝了访问，请检查插件设置中的 API 密钥。");
  }
  if (code === 501) throw fail("unsupported", "当前 Wow 音源不支持此操作。");
  if (code === 404 && path === "playlist/recommended") {
    throw fail("unsupported", "当前 Wow 服务没有推荐歌单接口。");
  }
  if (code === 404 && path === "playlist/list") {
    throw fail("unsupported", "当前 Wow 服务没有公共歌单接口。");
  }
  if (code === 404 && path === "user/favorite/tracks") {
    throw fail("unsupported", "当前 Wow 服务没有收藏歌曲接口。");
  }
  if (code === 404 && OPTIONAL_BROWSE_ROUTES.has(path)) {
    throw fail("unsupported", "当前 Wow 服务没有此浏览接口。");
  }
  if (code === 404 && (path === "playlist/detail" || path === "toplist/detail")) {
    throw fail("unavailable", "Wow 服务找不到此歌单。");
  }
  if (path === "track/url" && (code === 404 || code === 422)) {
    throw fail("unavailable", "Wow Origin 没有提供此歌曲可完整播放的地址。");
  }
  throw new Error(`Wow Origin 请求失败（${path}，状态码 ${code}）。`);
}

function wowGet(path, settings, params) {
  return wowRequest(path, settings, { params });
}

async function wowRequest(path, { base, key }, { params = {}, json } = {}) {
  const url = new URL(path, base);
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, String(value));
  }

  let response;
  try {
    response = await fetch(url.href, {
      headers: {
        Authorization: key,
        Accept: "application/json",
        ...(json === undefined ? {} : { "Content-Type": "application/json" }),
      },
      method: json === undefined ? "GET" : "POST",
      body: json === undefined ? undefined : JSON.stringify(json),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const detail = error.name === "TimeoutError" ? "请求超时" : "连接失败";
    throw new Error(`Wow Origin ${detail}（${path}）。`);
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    checkCode(response.status, path);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Wow Origin 响应读取失败或 JSON 无效（${path}）。`);
  }
  if (!Number.isInteger(body?.code)) {
    throw new Error(`Wow Origin 响应缺少有效的状态码（${path}）。`);
  }
  checkCode(body.code, path);
  return body.data;
}

function statusFor(settings) {
  const { base, key } = settings;
  if (cachedStatus?.base === base && cachedStatus.key === key && Date.now() < cachedStatus.expiresAt) {
    return cachedStatus.result;
  }
  const entry = { base, key, expiresAt: Date.now() + STATUS_TTL_MS };
  entry.result = wowGet("status", settings).then((status) => {
    if (status?.type !== "wow") throw new Error("服务响应不符合 Wow 协议。");
    return status;
  }).catch((error) => {
    if (cachedStatus === entry) cachedStatus = undefined;
    throw error;
  });
  cachedStatus = entry;
  return entry.result;
}

function hasCapability(status, capability) {
  return !Array.isArray(status.capabilities) || status.capabilities.includes(capability);
}

// Wow 响应校验与 MyGO 数据映射
function mapTrack(track) {
  const album = track.album;
  return {
    id: track.id,
    name: track.title,
    duration: Math.round(track.durationMs),
    artists: track.artists.map(({ id, name, coverUrl }) => ({ id, name, imageUrl: coverUrl })),
    album: {
      id: album.id,
      name: album.name,
      imageUrl: track.coverUrl || album.coverUrl,
    },
  };
}

function mapPlaylist(playlist) {
  return {
    id: playlist.id,
    name: playlist.name,
    imageUrl: playlist.coverUrl,
    description: playlist.description,
    owner: playlist.creator?.name,
    trackCount: playlist.trackCount,
    saved: playlist.favorite === true,
  };
}

function pageItems(data) {
  if (!Array.isArray(data?.items)) throw new Error("Wow 服务返回的分页列表无效。");
  return data.items;
}

async function discoveryTracks(settings, path, name) {
  const items = await wowGet(path, settings);
  if (!Array.isArray(items)) throw new Error(`Wow 服务返回的${name}曲目列表无效。`);
  return items.map(mapTrack);
}

// 首页、每日推荐、歌曲漫游、榜单和歌单广场
const PAGE_SIZE = 20;
const HOME_PLAYLIST_LIMIT = 12;
const TOPLIST_TRACK_LIMIT = 200;
const DAILY = { id: "wow-plugin:daily", name: "每日推荐", path: "track/daily" };
const ROAM = { id: "wow-plugin:roam", name: "歌曲漫游" };
const TOPLIST_ID_PREFIX = "wow-plugin:toplist:";

async function homePlaylistSection(settings, status) {
  const params = { offset: 0, limit: HOME_PLAYLIST_LIMIT };
  let items;
  try {
    items = pageItems(await wowGet("playlist/recommended", settings, params));
  } catch (error) {
    if (error.code !== "unsupported") throw error;
  }
  if (items?.length) {
    return { title: "推荐歌单", playlists: items.map(mapPlaylist) };
  }
  if (!hasCapability(status, "playlists")) {
    return { title: "推荐歌单", empty: "当前 Wow 音源暂无推荐歌单。" };
  }
  try {
    items = pageItems(await wowGet("playlist/list", settings, params));
  } catch (error) {
    if (error.code !== "unsupported") throw error;
    items = [];
  }
  return { title: "公共歌单", playlists: items.map(mapPlaylist), empty: "暂无可展示的歌单。" };
}

export async function home() {
  const settings = config();
  const status = await statusFor(settings);
  return { sections: [await homePlaylistSection(settings, status)] };
}

export async function stations() {
  const status = await statusFor(config());
  return hasCapability(status, "roamTracks") ? [ROAM] : [];
}

export async function stationNext({ id }) {
  if (id !== ROAM.id) throw fail("unavailable", "找不到此电台。");

  const settings = config();
  const status = await statusFor(settings);
  if (!hasCapability(status, "roamTracks")) return [];
  return discoveryTracks(settings, "track/roam", ROAM.name);
}

async function chartSections(settings) {
  const groups = await wowGet("toplist/list", settings);
  if (!Array.isArray(groups)) throw new Error("Wow 服务返回的榜单分组无效。");
  return groups.filter(({ list }) => list.length).map(({ name, list }) => ({
    title: name,
    playlists: list.map(({ id, name, coverUrl, updateFrequency }) => ({
      id: `${TOPLIST_ID_PREFIX}${id}`,
      name,
      imageUrl: coverUrl,
      owner: updateFrequency,
    })),
  }));
}

function squarePage(category, label, offset = 0) {
  const url = new URL("https://wow-plugin.invalid/playlist-square");
  if (category) url.searchParams.set("category", category);
  if (label) url.searchParams.set("label", label);
  if (offset) url.searchParams.set("offset", String(offset));
  return `playlist-square${url.search}`;
}

async function squareCategories(settings) {
  try {
    const items = await wowGet("playlist/category", settings);
    if (!Array.isArray(items)) throw new Error("Wow 服务返回的歌单分类无效。");
    return items.map(({ key, label }) => ({ title: label, page: squarePage(key, label) }));
  } catch (error) {
    if (error.code !== "unsupported") throw error;
    return [];
  }
}

async function squareSections(page, settings, status) {
  const { searchParams } = new URL(page, "https://wow-plugin.invalid/");
  const category = searchParams.get("category") || "";
  const label = searchParams.get("label") || category;
  const offset = Number(searchParams.get("offset") || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("歌单广场页码无效。");

  const params = { offset, limit: PAGE_SIZE };
  if (category) params.category = category;
  const data = await wowGet("playlist/list", settings, params);
  const items = pageItems(data);
  const sections = [{ title: label || "公共歌单", playlists: items.map(mapPlaylist), empty: "暂无歌单。" }];
  if (data.hasMore === true && items.length) {
    sections.push({ links: [{ title: "下一页", page: squarePage(category, label, offset + items.length) }] });
  }
  if (!category && offset === 0 && hasCapability(status, "playlistCategory")) {
    const links = await squareCategories(settings);
    if (links.length) sections.push({ title: "分类", links });
  }
  return sections;
}

export async function browse({ page }) {
  const daily = page === DAILY.id;
  const square = page === "playlist-square" || page.startsWith("playlist-square?");
  if (!daily && !square && page !== "charts") throw fail("unavailable", "找不到此浏览页。");

  const settings = config();
  const status = await statusFor(settings);
  const title = daily ? DAILY.name : square ? "歌单广场" : "榜单";
  const capability = daily ? "dailyTracks" : square ? "playlists" : "toplist";
  try {
    if (hasCapability(status, capability)) {
      const sections = daily
        ? [{ tracks: await discoveryTracks(settings, DAILY.path, DAILY.name), empty: "暂无歌曲。" }]
        : await (square ? squareSections(page, settings, status) : chartSections(settings));
      return { title, sections: sections.length ? sections : [{ empty: `暂无${title}。` }] };
    }
  } catch (error) {
    if (error.code !== "unsupported") throw error;
  }
  return { title, sections: [{ empty: `当前 Wow 音源未提供${title}。` }] };
}

// 收藏歌曲和歌单
const LIKED_PAGE_SIZE = 100;
let favorites;

function favoritesFor(settings) {
  if (favorites?.base !== settings.base || favorites.key !== settings.key) {
    favorites = { ...settings, changes: new Map() };
  }
  return favorites;
}

function favoriteSnapshot(state, refresh = false) {
  if (refresh || !state.snapshot) {
    const snapshot = discoveryTracks(state, "user/favorite/tracks", "收藏").then((tracks) => ({
      tracks,
      ids: new Set(tracks.map(({ id }) => id)),
    })).catch((error) => {
      if (state.snapshot === snapshot) state.snapshot = undefined;
      throw error;
    });
    state.snapshot = snapshot;
  }
  return state.snapshot;
}

export async function liked({ offset = 0 } = {}) {
  const settings = config();
  const state = favoritesFor(settings);
  const status = await statusFor(settings);
  if (status.stateless || !hasCapability(status, "favoriteTracks")) {
    throw fail("unsupported", "当前 Wow 音源不提供收藏歌曲。");
  }

  if (offset === 0) state.changes = new Map();
  const changes = state.changes;
  const { tracks } = await favoriteSnapshot(state, offset === 0);
  // MyGO inserts successful likes at the front and includes them in its offset.
  const prepended = [...changes.values()].filter(Boolean).length;
  const start = Math.max(0, offset - prepended);
  const remaining = changes.size ? tracks.filter(({ id }) => !changes.has(id)) : tracks;
  const end = start + LIKED_PAGE_SIZE;
  return { tracks: remaining.slice(start, end), more: end < remaining.length };
}

export async function isLiked({ ids }) {
  const settings = config();
  const state = favoritesFor(settings);
  const status = await statusFor(settings);
  if (status.stateless || !hasCapability(status, "favoriteTracks")) {
    throw fail("unsupported", "当前 Wow 音源不提供收藏歌曲。");
  }

  const snapshot = await favoriteSnapshot(state);
  return Object.fromEntries(ids.map((id) => [id, state.changes.get(id) ?? snapshot.ids.has(id)]));
}

export async function like({ id, on }) {
  const settings = config();
  const state = favoritesFor(settings);
  const status = await statusFor(settings);
  if (status.stateless || !hasCapability(status, "trackFavorite")) {
    throw fail("unsupported", "当前 Wow 音源不支持收藏或取消收藏歌曲。");
  }

  const result = await wowRequest("track/favorite", settings, { json: { id, status: on } });
  if (result?.success !== true || result.status !== on) {
    throw new Error(on ? "Wow Origin 未能收藏此歌曲。" : "Wow Origin 未能取消收藏此歌曲。");
  }
  state.changes = new Map(state.changes).set(id, on);
}

export async function playlists() {
  const settings = config();
  const status = await statusFor(settings);
  if (status.stateless || !hasCapability(status, "userPlaylists")) return [];

  const items = await wowGet("user/playlist/list", settings);
  if (!Array.isArray(items)) throw new Error("Wow 服务返回的账号歌单列表无效。");
  return items.map((item) => ({ ...mapPlaylist(item), mine: item.favorite === false }));
}

export async function playlist({ id }) {
  const settings = config();
  await statusFor(settings);
  if (id === DAILY.id) {
    const tracks = await discoveryTracks(settings, DAILY.path, DAILY.name);
    return { id, name: DAILY.name, imageUrl: tracks[0]?.album.imageUrl, trackCount: tracks.length, tracks };
  }
  const data = id.startsWith(TOPLIST_ID_PREFIX)
    ? await wowGet("toplist/detail", settings, { id: id.slice(TOPLIST_ID_PREFIX.length), limit: TOPLIST_TRACK_LIMIT })
    : await wowGet("playlist/detail", settings, { id });
  if (!Array.isArray(data?.tracks)) throw new Error("Wow 服务返回的歌单详情无效。");
  return { ...mapPlaylist(data), id, tracks: data.tracks.map(mapTrack) };
}

// 搜索
export async function search({ query, kind = "tracks", offset = 0 }) {
  if (kind !== "tracks" && kind !== "playlists") {
    throw fail("unsupported", "当前插件支持歌曲和歌单搜索。");
  }
  const keyword = query.trim();
  if (!keyword) return { [kind]: [], more: false };

  const settings = config();
  const status = await statusFor(settings);
  const capability = kind === "tracks" ? "searchTracks" : "searchPlaylists";
  if (!hasCapability(status, capability)) throw fail("unsupported", "当前 Wow 音源不支持此类搜索。");
  const data = await wowGet(`search/${kind}`, settings, { keyword, offset, limit: PAGE_SIZE });
  const items = pageItems(data);
  const mapItem = kind === "tracks" ? mapTrack : mapPlaylist;
  return { [kind]: items.map(mapItem), more: data.hasMore === true && items.length > 0 };
}

// 音频播放和歌词
const QUALITY_MAP = new Map([
  ["standard", ["standard"]],
  ["high", ["exhigh", "higher", "high", "standard"]],
  ["lossless", ["lossless", "hires", "exhigh", "higher", "high", "standard"]],
]);
const AUDIO_TYPES = new Set(["mp3", "flac", "ogg", "wav", "m4a", "aac"]);

export async function stream({ id, quality = "standard" }) {
  const settings = config();
  const status = await statusFor(settings);
  const candidates = QUALITY_MAP.get(quality);
  if (!candidates) throw fail("unsupported", "当前插件不支持所选音质。");
  const requested = candidates.find((key) => status.qualityMap?.some((option) => option.key === key));

  const data = await wowGet("track/url", settings, requested ? { id, quality: requested } : { id });
  const uri = data?.url?.trim();
  if (!uri) throw fail("unavailable", "Wow Origin 没有返回可用的播放地址。");
  let url;
  try {
    url = new URL(uri);
  } catch {
    throw fail("unavailable", "Wow Origin 返回了无效的播放地址。");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw fail("unavailable", "Wow Origin 返回了不支持的播放地址。");
  }

  const format = data.format?.trim().toLowerCase();
  const extension = url.pathname.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  const type = AUDIO_TYPES.has(format) ? format : extension;
  if (!AUDIO_TYPES.has(type)) throw fail("unavailable", "无法识别 Wow 音频的文件格式。");
  return { url: uri, type, quality: data.quality, bitRate: data.bitrate ?? undefined, size: Math.round(data.size) };
}

export async function lyrics({ id }) {
  const settings = config();
  await statusFor(settings);
  const data = await wowGet("track/lyrics", settings, { id });
  return { lrc: data.lyrics, translation: data.translatedLyrics };
}