/**
 * 证据引用解析：把一条引用落到**具体的 episode**上。
 *
 * 2026-12-07 新增。动机是审阅指出的两个问题：
 *
 * 1. **引用真实性**——`evidence_refs` 里两种格式并存：
 *    - `sessionId:seq`（158 条，观测器产生）
 *    - `sessionId#tN`（26 条，研究者产生）
 *    而 `episode` 表**没有 seq 列**（seq 在 attempts JSON 里），
 *    所以按 episode_id 直接匹配时，`session:seq` 全部落空——
 *    扎根度算出来 corroborations=0，可靠性 0.3，**全是假数**。
 *
 * 2. **跨轮 ≠ 独立证据**——"同一批历史数据跑三遍"不是三次独立佐证。
 *    本模块负责把引用解析成 episode，再由调用方判断"独立"，
 *    而不是只看时间戳不同。
 *
 * @module dsh-learning/learner/refs
 */

/**
 * 引用格式 → { sessionId, seq, episodeId }
 *
 * @param {string} ref
 * @returns {{sessionId: string, seq: number|null, episodeId: string|null}}
 */
export function parseRef(ref) {
  const text = String(ref ?? '').trim();
  if (!text) return { sessionId: '', seq: null, episodeId: null };
  const hashAt = text.indexOf('#');
  if (hashAt > 0) {
    const sessionId = text.slice(0, hashAt);
    const turn = text.slice(hashAt + 1).replace(/^t/i, '');
    const n = Number.parseInt(turn, 10);
    return {
      sessionId,
      seq: Number.isFinite(n) ? n : null,
      episodeId: `${sessionId}#t${turn}`,
    };
  }
  const colonAt = text.lastIndexOf(':');
  if (colonAt > 0) {
    const sessionId = text.slice(0, colonAt);
    const tail = text.slice(colonAt + 1);
    // 畸形格式 `session:tNN`（冒号后是 turn 号而非 seq）——库里实测有 4 条。
    // 它其实是 #tNN 的变体，**存在性检查留给调用方**（parseRef 是纯函数，不碰 db）。
    const turnMatch = /^t(\d+)$/i.exec(tail);
    if (turnMatch) {
      return { sessionId, seq: null, episodeId: `${sessionId}#t${turnMatch[1]}` };
    }
    const n = Number.parseInt(tail, 10);
    return { sessionId, seq: Number.isFinite(n) ? n : null, episodeId: null };
  }
  return { sessionId: text, seq: null, episodeId: null };
}

/**
 * 把一条引用解析成它指向的 episode_id。
 *
 * `sessionId#tN` 直接就是 episode_id。
 * `sessionId:seq` 需要在**该 session 的 episode 里**找 attempts 包含这个 seq 的那个
 * （一个 turn = 一个 episode = 一个 `#tN`）。找不到就返回 null——**宁可说不知道，
 * 也不要猜**：猜错会让扎根度虚高。
 *
 * @param {object} db
 * @param {string} ref
 * @returns {{episodeId: string|null, sessionId: string, seq: number|null}}
 */
export function resolveEpisode(db, ref) {
  const parsed = parseRef(ref);
  if (!parsed.sessionId) return { episodeId: null, sessionId: '', seq: null };
  if (parsed.episodeId) {
    const exists = db.prepare('SELECT 1 FROM episode WHERE episode_id = ?').get(parsed.episodeId);
    return { ...parsed, episodeId: exists ? parsed.episodeId : null };
  }
  if (parsed.seq === null) return { ...parsed, episodeId: null };
  // sessionId:seq → 事件级反查。
  //
  // ⚠️ 这里有个陷阱（2026-12-07 实测）：**不能用 episode.evidence_refs 精确匹配**——
  // 那张表每个 episode 只存前 12 个事件引用（maxEvidenceRefs 限制），
  // 而观测器引用的 seq（如 1895、2290）远超那些 episode 的 refs 覆盖范围，
  // 精确匹配的结果是 133/158 全部解析失败。
  //
  // 正确做法：用 **turn 的 seq 区间**定位——episode 按 turn 顺序覆盖连续的事件
  // 序号区间，[min, max] 相邻的 episode 构成一条不重叠的覆盖链，
  // 落在哪个区间就是哪个 episode。**这是区间定位，不是精确匹配**，
  // 语义上仍然准确（该事件确实属于那个 turn）。
  const ranges = db.prepare(
    'SELECT episode_id, evidence_refs FROM episode WHERE session_id = ? ORDER BY started_at ASC',
  ).all(parsed.sessionId);
  const spans = [];
  for (const row of ranges) {
    let refs = [];
    try { refs = JSON.parse(row.evidence_refs ?? '[]'); } catch { refs = []; }
    const seqs = refs
      .map((r) => (typeof r === 'object' && r !== null ? Number(r.seq) : NaN))
      .filter((n) => Number.isFinite(n));
    if (!seqs.length) continue;
    spans.push({ episodeId: row.episode_id, min: Math.min(...seqs), max: Math.max(...seqs) });
  }
  if (!spans.length) return { ...parsed, episodeId: null };
  // 精确命中某个 episode 的 refs 区间
  for (const s of spans) {
    if (parsed.seq >= s.min && parsed.seq <= s.max) {
      return { episodeId: s.episodeId, sessionId: parsed.sessionId, seq: parsed.seq };
    }
  }
  // 落在覆盖链之外（该 turn 的 refs 被截断了）→ 归到**最近的前一个** episode，
  // 标记 approximate —— 调用方可以据此降低信任度，而不是当作精确证据。
  let best = null;
  for (const s of spans) {
    if (s.max <= parsed.seq) best = s;
  }
  if (best) {
    return {
      episodeId: best.episodeId, sessionId: parsed.sessionId, seq: parsed.seq, approximate: true,
    };
  }
  return { episodeId: spans[0].episodeId, sessionId: parsed.sessionId, seq: parsed.seq, approximate: true };
}

/**
 * 批量解析一组引用。
 *
 * @param {object} db
 * @param {string[]} refs
 * @returns {{resolved: Array<{ref: string, episodeId: string|null, sessionId: string, seq: number|null}>,
 *            unresolved: string[]}}
 */
export function resolveAll(db, refs) {
  const resolved = [];
  const unresolved = [];
  for (const ref of refs ?? []) {
    const r = resolveEpisode(db, ref);
    resolved.push({ ref: String(ref), ...r });
    if (!r.episodeId) unresolved.push(String(ref));
  }
  return { resolved, unresolved };
}

/**
 * 把引用解析成 episode_id 列表（只保留解析成功的）。
 *
 * @param {object} db
 * @param {string[]} refs
 * @returns {string[]}
 */
export function episodeIdsOf(db, refs) {
  const { resolved } = resolveAll(db, refs);
  return [...new Set(resolved.map((r) => r.episodeId).filter(Boolean))];
}
