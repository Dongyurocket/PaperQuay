// @ts-check
'use strict';

const COMMUNITY_PALETTE = [
  '#2563eb',
  '#0891b2',
  '#7c3aed',
  '#db2777',
  '#ea580c',
  '#65a30d',
  '#0d9488',
  '#4f46e5',
  '#b45309',
  '#be123c',
  '#0284c7',
  '#9333ea',
];

const CONTENT_EDGE_WEIGHTS = {
  paper_cites_paper: 0.9,
  related_by_embedding: 0.4,
  custom_relation: 0.6,
  co_author: 0.4,
};

const TOPIC_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'of', 'in', 'on', 'to', 'with', 'by', 'from', 'as',
  'at', 'into', 'via', 'using', 'based', 'towards', 'toward', 'over', 'under', 'between',
  'through', 'without', 'about', 'after', 'before', 'during', 'within', 'beyond', 'across',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'can', 'could', 'may', 'might',
  'this', 'that', 'these', 'those', 'their', 'its', 'our', 'your', 'new', 'novel',
  'study', 'studies', 'paper', 'papers', 'article', 'research', 'analysis', 'approach',
  'method', 'methods', 'model', 'models', 'system', 'systems', 'framework', 'survey',
  'review', 'overview', 'evaluation', 'empirical', 'experimental', 'application', 'applications',
  'efficient', 'effective', 'improved', 'improving', 'enhanced', 'deep', 'large', 'multi',
  'high', 'low', 'real', 'time', 'data', 'learning', 'neural', 'network', 'networks',
  '基于', '研究', '方法', '模型', '系统', '分析', '综述', '改进', '设计', '应用', '实验', '问题',
]);

/**
 * @typedef {{
 *   id: string,
 *   type?: string,
 *   label?: string,
 *   tags?: Array<string | { name?: string }>,
 *   degree?: number,
 * }} CommunityNodeInput
 */

/**
 * @typedef {{
 *   source: string,
 *   target: string,
 *   type?: string,
 *   weight?: number,
 *   similarity?: number,
 * }} CommunityEdgeInput
 */

/**
 * @typedef {{
 *   id: string,
 *   label: string,
 *   color: string,
 *   size: number,
 *   paperIds: string[],
 *   keywords: string[],
 *   topTags: string[],
 *   representativePaperId: string,
 *   representativeTitle: string,
 * }} GraphCommunitySummary
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function extractTopicTokens(text) {
  const cleaned = cleanText(text).toLowerCase();
  if (!cleaned) return [];

  /** @type {string[]} */
  const tokens = [];
  const latinMatches = cleaned.match(/[a-z][a-z0-9-]{2,}/g) ?? [];
  for (const token of latinMatches) {
    if (!TOPIC_STOPWORDS.has(token)) {
      tokens.push(token);
    }
  }

  const cjkRuns = cleaned.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length <= 4 && !TOPIC_STOPWORDS.has(run)) {
      tokens.push(run);
    }
    for (let index = 0; index <= run.length - 2; index += 1) {
      const gram = run.slice(index, index + 2);
      if (!TOPIC_STOPWORDS.has(gram)) {
        tokens.push(gram);
      }
    }
  }

  return tokens;
}

/**
 * @param {string[]} texts
 * @param {{ limit?: number, documentFrequency?: Map<string, number>, totalDocs?: number }} [options]
 * @returns {string[]}
 */
function extractSalientTopicTerms(texts, options = {}) {
  const limit = Math.max(1, Math.trunc(Number(options.limit) || 4));
  const totalDocs = Math.max(1, Number(options.totalDocs) || texts.length || 1);
  const docFreq = options.documentFrequency ?? null;

  /** @type {Map<string, number>} */
  const tf = new Map();
  /** @type {Map<string, number>} */
  const localDf = new Map();

  for (const text of texts) {
    const tokens = extractTopicTokens(text);
    const seenInDoc = new Set();
    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1);
      if (!seenInDoc.has(token)) {
        seenInDoc.add(token);
        localDf.set(token, (localDf.get(token) ?? 0) + 1);
      }
    }
  }

  return Array.from(tf.entries())
    .map(([token, count]) => {
      const df = docFreq ? (docFreq.get(token) ?? localDf.get(token) ?? 1) : (localDf.get(token) ?? 1);
      const idf = Math.log(1 + totalDocs / (1 + df));
      return { token, score: count * idf, count };
    })
    .sort((left, right) => right.score - left.score || right.count - left.count || left.token.localeCompare(right.token))
    .slice(0, limit)
    .map((item) => item.token);
}

/**
 * @param {CommunityEdgeInput} edge
 * @returns {number}
 */
function resolveContentEdgeWeight(edge) {
  const type = cleanText(edge?.type);
  if (type === 'paper_cites_paper') {
    return CONTENT_EDGE_WEIGHTS.paper_cites_paper;
  }
  if (type === 'related_by_embedding') {
    const rawWeight = Number(edge?.weight);
    const rawSimilarity = Number(edge?.similarity);
    const candidate = Number.isFinite(rawWeight) && rawWeight > 0
      ? rawWeight
      : Number.isFinite(rawSimilarity) && rawSimilarity > 0
        ? rawSimilarity
        : CONTENT_EDGE_WEIGHTS.related_by_embedding;
    return Math.max(0.15, candidate);
  }
  if (type === 'custom_relation') {
    const rawWeight = Number(edge?.weight);
    return Math.max(0.3, Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : CONTENT_EDGE_WEIGHTS.custom_relation);
  }
  if (type === 'co_author') {
    const rawWeight = Number(edge?.weight);
    return Math.max(0.2, Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : CONTENT_EDGE_WEIGHTS.co_author);
  }
  return 0;
}

/**
 * @param {string} title
 * @param {number} [maxLength]
 * @returns {string}
 */
function truncateClusterTitle(title, maxLength = 32) {
  const cleaned = cleanText(title);
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

/**
 * @param {number} nodeCount
 * @param {Array<Map<number, number>>} neighbors
 * @param {Float64Array} selfLoops
 * @param {number} gamma
 * @returns {number[]}
 */
function runLouvainPasses(nodeCount, neighbors, selfLoops, gamma) {
  let currentCount = nodeCount;
  /** @type {Array<Map<number, number>>} */
  let currentNeighbors = neighbors;
  let currentSelfLoops = selfLoops;
  /** @type {number[][]} */
  const levelMaps = [];

  for (let level = 0; level < 8; level += 1) {
    const k = new Float64Array(currentCount);
    let twoM = 0;
    for (let u = 0; u < currentCount; u += 1) {
      let deg = currentSelfLoops[u];
      for (const weight of currentNeighbors[u].values()) {
        deg += weight;
      }
      k[u] = deg;
      twoM += deg;
    }

    if (twoM <= 0) break;

    const comm = Array.from({ length: currentCount }, (_, index) => index);
    const sumTot = Float64Array.from(k);
    let movedAnyLevel = false;

    for (let pass = 0; pass < 25; pass += 1) {
      let movedInPass = false;

      for (let i = 0; i < currentCount; i += 1) {
        const oldComm = comm[i];
        const kI = k[i];
        if (kI <= 0) continue;

        sumTot[oldComm] -= kI;

        /** @type {Map<number, number>} */
        const kInByComm = new Map();
        kInByComm.set(oldComm, 0);
        for (const [neighbor, weight] of currentNeighbors[i]) {
          const targetComm = comm[neighbor];
          kInByComm.set(targetComm, (kInByComm.get(targetComm) ?? 0) + weight);
        }

        const stayGain = (kInByComm.get(oldComm) ?? 0) - gamma * (sumTot[oldComm] * kI) / twoM;
        let bestComm = oldComm;
        let bestGain = stayGain;

        const candidateComms = Array.from(kInByComm.keys()).sort((a, b) => a - b);
        for (const candidateComm of candidateComms) {
          if (candidateComm === oldComm) continue;
          const gain = (kInByComm.get(candidateComm) ?? 0) - gamma * (sumTot[candidateComm] * kI) / twoM;
          if (gain > bestGain + 1e-9) {
            bestGain = gain;
            bestComm = candidateComm;
          }
        }

        comm[i] = bestComm;
        sumTot[bestComm] += kI;
        if (bestComm !== oldComm) {
          movedInPass = true;
          movedAnyLevel = true;
        }
      }

      if (!movedInPass) break;
    }

    if (!movedAnyLevel) break;

    /** @type {Map<number, number>} */
    const renumber = new Map();
    const compact = new Array(currentCount);
    for (let i = 0; i < currentCount; i += 1) {
      const c = comm[i];
      let mapped = renumber.get(c);
      if (mapped === undefined) {
        mapped = renumber.size;
        renumber.set(c, mapped);
      }
      compact[i] = mapped;
    }

    levelMaps.push(compact);
    const nextCount = renumber.size;
    if (nextCount >= currentCount || nextCount <= 1) break;

    /** @type {Array<Map<number, number>>} */
    const nextNeighbors = Array.from({ length: nextCount }, () => new Map());
    const nextSelfLoops = new Float64Array(nextCount);

    for (let u = 0; u < currentCount; u += 1) {
      const cu = compact[u];
      nextSelfLoops[cu] += currentSelfLoops[u];
      for (const [v, weight] of currentNeighbors[u]) {
        const cv = compact[v];
        if (cu === cv) {
          nextSelfLoops[cu] += weight;
        } else {
          nextNeighbors[cu].set(cv, (nextNeighbors[cu].get(cv) ?? 0) + weight);
        }
      }
    }

    currentCount = nextCount;
    currentNeighbors = nextNeighbors;
    currentSelfLoops = nextSelfLoops;
  }

  const finalComm = Array.from({ length: nodeCount }, (_, index) => index);
  for (const map of levelMaps) {
    for (let i = 0; i < nodeCount; i += 1) {
      finalComm[i] = map[finalComm[i]];
    }
  }
  return finalComm;
}

/**
 * @param {readonly CommunityNodeInput[]} nodes
 * @param {readonly CommunityEdgeInput[]} edges
 * @param {{ resolution?: number, minCommunitySize?: number }} [options]
 * @returns {{
 *   communities: GraphCommunitySummary[],
 *   assignmentByNodeId: Map<string, { clusterId: string, clusterLabel: string, clusterColor: string }>,
 * }}
 */
function detectGraphCommunities(nodes, edges, options = {}) {
  const gamma = Number.isFinite(Number(options.resolution)) ? Math.max(0.1, Number(options.resolution)) : 1.0;
  const minCommunitySize = Math.max(2, Math.trunc(Number(options.minCommunitySize) || 2));

  const paperNodes = (Array.isArray(nodes) ? nodes : [])
    .filter((node) => node && node.type === 'paper' && cleanText(node.id))
    .slice()
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));

  /** @type {Map<string, { clusterId: string, clusterLabel: string, clusterColor: string }>} */
  const assignmentByNodeId = new Map();
  if (paperNodes.length < minCommunitySize) {
    return { communities: [], assignmentByNodeId };
  }

  const paperIndexById = new Map(paperNodes.map((node, index) => [node.id, index]));
  /** @type {Array<Map<number, number>>} */
  const fullNeighbors = Array.from({ length: paperNodes.length }, () => new Map());

  for (const edge of Array.isArray(edges) ? edges : []) {
    if (!edge || edge.source === edge.target) continue;
    const u = paperIndexById.get(edge.source);
    const v = paperIndexById.get(edge.target);
    if (u === undefined || v === undefined) continue;
    const weight = resolveContentEdgeWeight(edge);
    if (!(weight > 0)) continue;
    fullNeighbors[u].set(v, (fullNeighbors[u].get(v) ?? 0) + weight);
    fullNeighbors[v].set(u, (fullNeighbors[v].get(u) ?? 0) + weight);
  }

  // 忽略在内容图中度数为 0 的孤立节点，避免单点影响模块度或形成假社区。
  /** @type {number[]} */
  const activeOrigIndices = [];
  /** @type {Map<number, number>} */
  const origToActive = new Map();
  for (let index = 0; index < paperNodes.length; index += 1) {
    if (fullNeighbors[index].size > 0) {
      origToActive.set(index, activeOrigIndices.length);
      activeOrigIndices.push(index);
    }
  }

  if (activeOrigIndices.length < minCommunitySize) {
    return { communities: [], assignmentByNodeId };
  }

  /** @type {Array<Map<number, number>>} */
  const activeNeighbors = activeOrigIndices.map((origIndex) => {
    /** @type {Map<number, number>} */
    const mapped = new Map();
    for (const [neighborOrig, weight] of fullNeighbors[origIndex]) {
      const targetActive = origToActive.get(neighborOrig);
      if (targetActive !== undefined) mapped.set(targetActive, weight);
    }
    return mapped;
  });
  const selfLoops = new Float64Array(activeOrigIndices.length);
  const rawAssignments = runLouvainPasses(activeOrigIndices.length, activeNeighbors, selfLoops, gamma);

  /** @type {Map<number, number[]>} */
  const grouped = new Map();
  for (let activeIdx = 0; activeIdx < activeOrigIndices.length; activeIdx += 1) {
    const c = rawAssignments[activeIdx];
    const origIdx = activeOrigIndices[activeIdx];
    const list = grouped.get(c);
    if (list) list.push(origIdx);
    else grouped.set(c, [origIdx]);
  }

  const eligibleGroups = Array.from(grouped.values())
    .filter((members) => members.length >= minCommunitySize)
    .map((members) => members.sort((left, right) => paperNodes[left].id.localeCompare(paperNodes[right].id)))
    .sort((left, right) => (
      right.length - left.length
      || paperNodes[left[0]].id.localeCompare(paperNodes[right[0]].id)
    ));

  if (eligibleGroups.length === 0) {
    return { communities: [], assignmentByNodeId };
  }

  /** @type {Map<string, number>} */
  const libraryDf = new Map();
  for (const node of paperNodes) {
    const uniqueTokens = new Set(extractTopicTokens(cleanText(node.label)));
    for (const token of uniqueTokens) {
      libraryDf.set(token, (libraryDf.get(token) ?? 0) + 1);
    }
  }

  /** @type {GraphCommunitySummary[]} */
  const communities = [];

  eligibleGroups.forEach((memberIndices, index) => {
    const communityId = `community-${index + 1}`;
    const color = COMMUNITY_PALETTE[index % COMMUNITY_PALETTE.length];
    const memberSet = new Set(memberIndices);

    /** @type {Map<string, { display: string, count: number }>} */
    const tagCounts = new Map();
    const memberTexts = [];
    let representativeOrigIndex = memberIndices[0];
    let bestIntraWeight = -1;
    let bestDegree = -1;

    for (const origIdx of memberIndices) {
      const node = paperNodes[origIdx];
      memberTexts.push(cleanText(node.label));

      for (const rawTag of Array.isArray(node.tags) ? node.tags : []) {
        const display = cleanText(typeof rawTag === 'string' ? rawTag : rawTag?.name);
        if (!display) continue;
        const key = display.toLowerCase();
        const existing = tagCounts.get(key);
        if (existing) existing.count += 1;
        else tagCounts.set(key, { display, count: 1 });
      }

      let intraWeight = 0;
      let totalWeight = 0;
      for (const [neighborIdx, weight] of fullNeighbors[origIdx]) {
        totalWeight += weight;
        if (memberSet.has(neighborIdx)) intraWeight += weight;
      }
      if (
        intraWeight > bestIntraWeight
        || (intraWeight === bestIntraWeight && totalWeight > bestDegree)
      ) {
        bestIntraWeight = intraWeight;
        bestDegree = totalWeight;
        representativeOrigIndex = origIdx;
      }
    }

    const minTagSupport = Math.max(2, Math.ceil(memberIndices.length * 0.35));
    const topTags = Array.from(tagCounts.values())
      .filter((entry) => entry.count >= minTagSupport || (tagCounts.size <= 2 && entry.count >= 1 && memberIndices.length <= 3))
      .sort((left, right) => right.count - left.count || left.display.localeCompare(right.display))
      .slice(0, 3)
      .map((entry) => entry.display);

    const keywords = extractSalientTopicTerms(memberTexts, {
      limit: 5,
      documentFrequency: libraryDf,
      totalDocs: paperNodes.length,
    });

    const representativeNode = paperNodes[representativeOrigIndex];
    const representativeTitle = cleanText(representativeNode.label) || representativeNode.id;
    const namingParts = [];
    for (const tag of topTags) {
      if (namingParts.length >= 2) break;
      namingParts.push(tag);
    }
    for (const keyword of keywords) {
      if (namingParts.length >= 2) break;
      if (!namingParts.some((part) => part.toLowerCase() === keyword.toLowerCase())) {
        namingParts.push(keyword);
      }
    }

    const label = namingParts.length > 0
      ? namingParts.join(' · ')
      : truncateClusterTitle(representativeTitle, 32);

    const paperIds = memberIndices.map((origIdx) => paperNodes[origIdx].id);
    for (const paperNodeId of paperIds) {
      assignmentByNodeId.set(paperNodeId, {
        clusterId: communityId,
        clusterLabel: label,
        clusterColor: color,
      });
    }

    communities.push({
      id: communityId,
      label,
      color,
      size: paperIds.length,
      paperIds,
      keywords,
      topTags,
      representativePaperId: representativeNode.id,
      representativeTitle,
    });
  });

  return { communities, assignmentByNodeId };
}

module.exports = {
  COMMUNITY_PALETTE,
  detectGraphCommunities,
  extractSalientTopicTerms,
  extractTopicTokens,
};
