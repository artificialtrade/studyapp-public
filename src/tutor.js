// The maths tutor — hands-free voice sync, streaming chat, thinking dial, and automatic ink sync
// reading the page the Apple Pencil just drew on.
//
// mountTutor(el, {state, getUnit, toPNG, toTutorImage, getReaderPage})
//   -> {ask, mark, setThinking, stopVoice, stopAllVoice, stopWatch, say,
//       isVoiceActive, toggleVoiceSync, startLive}

const TIERS = [
  ['low', 'Low', 'flash-lite'],
  ['medium', 'Med', 'flash'],
  ['high', 'High', 'hydrogen'],
  ['max', 'Max', 'Neon'],
];
const TIER_KEY = 'study.thinking';

// ---- pure voice helpers (exported for unit tests & deterministic behavior) --------------------

function expandLatexMath(expr) {
  let s = String(expr || '');
  // Unwrap \text{...}, \mathrm{...}, \mathbf{...}
  for (let i = 0; i < 3; i += 1) {
    s = s.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, ' $1 ');
  }
  // Remove sizing/spacing macros
  s = s.replace(/\\(?:left|right|bigg|Bigg|big|Big|qquad|quad)(?![a-zA-Z])/g, ' ');
  s = s.replace(/\\[,;!: ]/g, ' ');

  // Fractions: iterate to handle simple nested braces like \frac{x^2+1}{2x}
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/g, ' $1 over $2 ');
    if (next === s) break;
    s = next;
  }

  // Roots
  s = s
    .replace(/\\sqrt\[3\]\{([^{}]+)\}/g, ' cube root of $1 ')
    .replace(/\\sqrt\[([^\]]+)\]\{([^{}]+)\}/g, ' $1th root of $2 ')
    .replace(/\\sqrt\{([^{}]+)\}/g, ' square root of $1 ');

  // Inverse trig before general powers
  s = s
    .replace(/\\sin\s*\^\s*(?:\{-1\}|-1)/g, ' inverse sine ')
    .replace(/\\cos\s*\^\s*(?:\{-1\}|-1)/g, ' inverse cosine ')
    .replace(/\\tan\s*\^\s*(?:\{-1\}|-1)/g, ' inverse tangent ')
    .replace(/\\arcsin\b/g, ' arc sine ')
    .replace(/\\arccos\b/g, ' arc cosine ')
    .replace(/\\arctan\b/g, ' arc tangent ');

  // Powers / exponents
  s = s
    .replace(/\^\s*(?:\{2\}|2)(?![0-9])/g, ' squared ')
    .replace(/\^\s*(?:\{3\}|3)(?![0-9])/g, ' cubed ')
    .replace(/\^\s*(?:\{-1\}|-1)(?![0-9])/g, ' to the negative 1 ')
    .replace(/\^\s*\{([^{}]+)\}/g, ' to the power of $1 ')
    .replace(/\^\s*([a-zA-Z0-9])/g, ' to the $1 ');

  // Subscripts
  s = s
    .replace(/_\s*\{([^{}]+)\}/g, ' sub $1 ')
    .replace(/_\s*([a-zA-Z0-9])/g, ' sub $1 ');

  // Trig, logs, calculus, Greek letters, relations
  const macros = [
    [/\\sin\b/g, ' sine '], [/\\cos\b/g, ' cosine '], [/\\tan\b/g, ' tangent '],
    [/\\sec\b/g, ' secant '], [/\\csc\b/g, ' cosecant '], [/\\cot\b/g, ' cotangent '],
    [/\\ln\b/g, ' natural log '], [/\\log\b/g, ' log '], [/\\exp\b/g, ' e to the '],
    [/\\int\b/g, ' integral of '], [/\\sum\b/g, ' sum of '], [/\\lim\b/g, ' limit of '],
    [/\\infty\b/g, ' infinity '],
    [/\\pi\b/g, ' pi '], [/\\theta\b/g, ' theta '], [/\\alpha\b/g, ' alpha '],
    [/\\beta\b/g, ' beta '], [/\\gamma\b/g, ' gamma '], [/\\delta\b/g, ' delta '],
    [/\\Delta\b/g, ' delta '], [/\\lambda\b/g, ' lambda '], [/\\mu\b/g, ' mu '],
    [/\\sigma\b/g, ' sigma '], [/\\Sigma\b/g, ' sigma '], [/\\phi\b/g, ' phi '],
    [/\\omega\b/g, ' omega '], [/\\epsilon\b/g, ' epsilon '], [/\\varepsilon\b/g, ' epsilon '],
    [/\\pm\b/g, ' plus or minus '], [/\\mp\b/g, ' minus or plus '],
    [/\\times\b/g, ' times '], [/\\cdot\b/g, ' times '], [/\\div\b/g, ' divided by '],
    [/\\leq?\b/g, ' less than or equal to '], [/\\geq?\b/g, ' greater than or equal to '],
    [/\\neq?\b/g, ' not equal to '], [/\\approx\b/g, ' approximately equal to '],
    [/\\equiv\b/g, ' equivalent to '],
    [/\\(?:implies|Rightarrow)\b/g, ' implies '],
    [/\\(?:to|rightarrow)\b/g, ' approaches '],
    [/\\notin\b/g, ' not in '], [/\\in\b/g, ' in '],
  ];
  for (const [re, rep] of macros) s = s.replace(re, rep);

  // Unary negative BEFORE replacing operators with words (preserves binary subtraction like x - 2)
  s = s.replace(/(^\s*|(?:[=(,+*/<>\[{]|equals|plus|minus|times|over|of|to|implies)\s*)-(\s*[a-zA-Z0-9])/g, '$1 negative $2');

  // Operators inside math expressions (safe here, won't mangle English hyphens outside math)
  s = s
    .replace(/<=/g, ' less than or equal to ')
    .replace(/>=/g, ' greater than or equal to ')
    .replace(/!=/g, ' not equal to ')
    .replace(/=>/g, ' implies ')
    .replace(/->/g, ' approaches ')
    .replace(/=/g, ' equals ')
    .replace(/\+/g, ' plus ')
    .replace(/-/g, ' minus ')
    .replace(/\*/g, ' times ')
    .replace(/</g, ' less than ')
    .replace(/>/g, ' greater than ');

  // Remove remaining LaTeX command slashes & braces
  s = s.replace(/\\[a-zA-Z]+/g, ' ').replace(/[{}]/g, ' ');
  return s;
}

export function mathToSpeech(text) {
  let s = String(text || '');
  if (!s) return '';

  // Convert delimited math first so +/-/= rules only affect math
  s = s
    .replace(/\$\$([\s\S]*?)\$\$/g, (_, m) => ` ${expandLatexMath(m)} `)
    .replace(/\$([^$\n]+?)\$/g, (_, m) => ` ${expandLatexMath(m)} `)
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, m) => ` ${expandLatexMath(m)} `)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, m) => ` ${expandLatexMath(m)} `);

  // Handle any bare LaTeX macros that appeared outside $...$
  if (/\\[a-zA-Z]+/.test(s)) {
    s = s
      .replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/g, ' $1 over $2 ')
      .replace(/\\sqrt\{([^{}]+)\}/g, ' square root of $1 ')
      .replace(/\\pi\b/g, ' pi ')
      .replace(/\\theta\b/g, ' theta ')
      .replace(/\\pm\b/g, ' plus or minus ')
      .replace(/\\times\b/g, ' times ')
      .replace(/\\cdot\b/g, ' times ')
      .replace(/\\leq?\b/g, ' less than or equal to ')
      .replace(/\\geq?\b/g, ' greater than or equal to ')
      .replace(/\\neq?\b/g, ' not equal to ')
      .replace(/\\infty\b/g, ' infinity ');
  }

  // Common Unicode math symbols in plain prose
  s = s
    .replace(/²/g, ' squared')
    .replace(/³/g, ' cubed')
    .replace(/√/g, ' square root of ')
    .replace(/π/g, ' pi ')
    .replace(/±/g, ' plus or minus ')
    .replace(/×/g, ' times ')
    .replace(/÷/g, ' divided by ')
    .replace(/≤/g, ' less than or equal to ')
    .replace(/≥/g, ' greater than or equal to ')
    .replace(/≠/g, ' not equal to ')
    .replace(/≈/g, ' approximately equal to ')
    .replace(/∞/g, ' infinity ')
    .replace(/°/g, ' degrees ');

  // Clean markdown syntax without losing content
  s = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/[#_>|\\{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return s.slice(0, 1400);
}

export const speakable = mathToSpeech;

const ABBREV_END_RE = /\b(?:p|pp|e\.g|i\.e|vs|fig|eq|no|dr|mr|mrs|ms|st)$/i;

function findClauseSplit(str, minChars, limit) {
  const end = Math.min(str.length, limit);
  let dollars = 0;
  for (let i = 0; i < end; i += 1) {
    const ch = str[i];
    if (ch === '$' && (i === 0 || str[i - 1] !== '\\')) dollars += 1;
    if (dollars % 2 !== 0) continue;
    if (ch === ',' || ch === ';' || ch === ':') {
      if (i + 1 < str.length && /\s/.test(str[i + 1]) && str.slice(0, i + 1).trim().length >= minChars) {
        let next = i + 1;
        while (next < str.length && /\s/.test(str[next])) next += 1;
        return next;
      }
    } else if (ch === '—' || ch === '–') {
      if (i + 1 < str.length && str.slice(0, i + 1).trim().length >= minChars) {
        let next = i + 1;
        while (next < str.length && /\s/.test(str[next])) next += 1;
        return next;
      }
    }
  }
  return -1;
}

export function extractStreamingSentences(buf, opts = {}) {
  const flush = Boolean(opts.flush);
  const minLen = opts.minLen ?? 8;
  const firstClauseMinLen = opts.firstClauseMinLen ?? 42;
  const maxClauseLen = opts.maxClauseLen ?? 160;
  const allowEarlyFirstClause = opts.first !== undefined ? Boolean(opts.first) : true;
  let text = String(buf || '');
  const sentences = [];

  while (text.length) {
    const isFirstChunk = allowEarlyFirstClause && sentences.length === 0;
    const curMinLen = isFirstChunk ? Math.min(minLen, 8) : minLen;
    let splitIdx = -1;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\n') {
        if (i >= curMinLen || sentences.length > 0) {
          splitIdx = i + 1;
          break;
        }
        continue;
      }
      if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
        const prev = i > 0 ? text[i - 1] : '';
        const next = i + 1 < text.length ? text[i + 1] : '';
        // Don't split decimals like 3.14
        if (ch === '.' && /\d/.test(prev) && /\d/.test(next)) continue;
        // Require trailing whitespace or end-of-buffer when flushing
        if (next && !/[\s)"'\]”]/.test(next)) continue;
        // Advance past closing quotes/parens and trailing whitespace
        let end = i + 1;
        while (end < text.length && /[)"'\]”!?…]/.test(text[end])) end += 1;
        if (end < text.length && !/\s/.test(text[end])) continue;
        if (end === text.length && !flush) continue;
        // Protect common abbreviations like "p. 42", "e.g. x"
        if (ch === '.') {
          const beforeDot = text.slice(0, i);
          if (ABBREV_END_RE.test(beforeDot)) continue;
        }
        while (end < text.length && /\s/.test(text[end])) end += 1;
        const candidate = text.slice(0, end).trim();
        if (candidate.length >= curMinLen || flush) {
          splitIdx = end;
          break;
        }
      }
    }

    if (splitIdx === -1 && !flush && isFirstChunk && text.length >= firstClauseMinLen) {
      // Flush first spoken clause cleanly on , ; : — once >= 42 chars so TTS starts immediately
      splitIdx = findClauseSplit(text, firstClauseMinLen, text.length);
    }

    if (splitIdx === -1 && text.length >= maxClauseLen) {
      // Split at a natural clause break so TTS stays smooth on long sentences
      splitIdx = findClauseSplit(text, firstClauseMinLen, maxClauseLen);
    }

    if (splitIdx === -1) break;
    const part = text.slice(0, splitIdx).trim();
    text = text.slice(splitIdx);
    if (part) sentences.push(part);
  }

  if (flush) {
    const tail = text.trim();
    if (tail) sentences.push(tail);
    text = '';
  }

  return { sentences, rest: text };
}

function splitToMaxLen(str, maxLen) {
  const s = String(str || '').trim();
  if (!s || s.length <= maxLen) return s ? [s] : [];
  const pieces = [];
  let rest = s;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf(' ', maxLen);
    if (cut < Math.floor(maxLen * 0.4)) cut = maxLen;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

export function sentenceChunks(text, maxLen = 200) {
  const { sentences } = extractStreamingSentences(text, { flush: true, minLen: 8, maxClauseLen: maxLen });
  const out = [];
  let cur = '';
  for (const rawPart of sentences) {
    for (const part of splitToMaxLen(rawPart, maxLen)) {
      if (!part) continue;
      // Keep the very first chunk crisp and short for minimum first-audio latency
      const cap = out.length === 0 ? Math.min(140, maxLen) : maxLen;
      if (cur && (cur.length + 1 + part.length) > cap) {
        out.push(cur);
        cur = part;
      } else {
        cur = cur ? `${cur} ${part}` : part;
      }
    }
  }
  if (cur) out.push(cur);
  return out.slice(0, 12);
}

const EXCLUDED_VOICE_RE = /\b(alex|daniel|fred|aaron|albert|arthur|oliver|george|evan|nathan|tom|gordon|jamie|lee|malcolm|martin|rishi|bruce|bad\s*news|bahh|bells|boing|bubbles|cellos|deranged|eddy|eloquence|flo|good\s*news|grandma|grandpa|hysterical|jester|junior|kathy|organ|princess|ralph|reed|rocko|sandy|shelley|superstar|trinoids|whisper|wobble|zarvox|novelty|male|man)\b/i;

const PREFERRED_US_FEMALE_TIERS = [
  [/\bava\b/i, 90],
  [/\bzoe\b/i, 84],
  [/\ballison\b/i, 78],
  [/\bnicky\b/i, 72],
  [/\bsamantha\b/i, 66],
  [/\bjoelle\b/i, 60],
];

const OTHER_FEMALE_VOICE_RE = /\b(susan|victoria|karen|moira|tessa|aria|jenny|sara|emma|michelle|zira|noelle|stephanie|female|woman)\b/i;

function isExcludedVoice(v) {
  const name = String(v?.name || '');
  const uri = String(v?.voiceURI || '').replace(/[._-]+/g, ' ');
  return EXCLUDED_VOICE_RE.test(name) || EXCLUDED_VOICE_RE.test(uri);
}

export function pickVoice(voices) {
  let list = voices;
  if (!Array.isArray(list)) {
    try {
      list = (typeof window !== 'undefined' && window.speechSynthesis && typeof window.speechSynthesis.getVoices === 'function')
        ? window.speechSynthesis.getVoices()
        : [];
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list) || !list.length) return null;

  let best = null;
  let bestScore = -Infinity;

  for (const v of list) {
    if (!v) continue;
    const lang = String(v.lang || '');
    if (!/^en(?:[-_]|$)/i.test(lang)) continue;
    if (isExcludedVoice(v)) continue;

    const name = String(v.name || '');
    const uri = String(v.voiceURI || '');
    const uriNorm = uri.replace(/[._-]+/g, ' ');
    const isEnUS = /^en[-_]US(?:$|[-_])/i.test(lang);
    const isPremium = /\bpremium\b/i.test(name) || /\bpremium\b/i.test(uriNorm);
    const isEnhanced = /\benhanced\b/i.test(name) || /\benhanced\b/i.test(uriNorm);
    const isNatural = /\b(?:natural|neural)\b/i.test(name) || /\b(?:natural|neural)\b/i.test(uriNorm);

    let score = 0;
    if (isEnUS) score += 2000;

    if (v.localService === true) score += 250;
    else if (v.localService === false) score -= 250;

    let femaleRank = 0;
    for (const [re, pts] of PREFERRED_US_FEMALE_TIERS) {
      if (re.test(name) || re.test(uriNorm)) {
        femaleRank = 100 + pts;
        break;
      }
    }
    if (!femaleRank && /\bsiri\b/i.test(`${name} ${uriNorm}`)) {
      femaleRank = /\bfemale\b/i.test(`${name} ${uriNorm}`) ? 154 : 144;
    }
    if (!femaleRank && (OTHER_FEMALE_VOICE_RE.test(name) || OTHER_FEMALE_VOICE_RE.test(uriNorm))) {
      femaleRank = 134;
    }

    score += femaleRank;

    if (femaleRank > 0) {
      if (isPremium) score += 400;
      else if (isEnhanced) score += 300;
      else if (isNatural) score += 200;
    } else {
      if (isPremium) score += 80;
      else if (isEnhanced) score += 60;
      else if (isNatural) score += 40;
    }

    if (score > bestScore) {
      bestScore = score;
      best = v;
    }
  }

  return best;
}

export function computeInkFingerprint(ink, unit = {}) {
  const uKey = `${unit.module || ''}:${unit.unit ?? ''}:${unit.page ?? 1}`;
  if (!ink) return { fp: '', hasStrokes: false };
  const st = ink.state;
  const strokes = Array.isArray(st?.strokes) ? st.strokes : [];
  const count = strokes.length;
  const hist = typeof st?.histIndex === 'number' ? st.histIndex : 0;
  const seq = typeof ink.changeSeq === 'number' ? ink.changeSeq : 0;
  return {
    fp: `${uKey}|${seq}|${count}|${hist}`,
    hasStrokes: count > 0,
  };
}

const WORK_REF_RE = /\b(check|look|see|page|work|working|step|line|wrote|written|drew|drawn|drawing|equation|graph|diagram|right|wrong|mistake|correct|this|here)\b/i;
const ACK_UNIT = '(?:ok|okay|got it|thanks|thank you|yes|yeah|yep|no|nope|repeat that|say that again|slower|continue|go on|please|alright|all right|sure)';
const PURE_ACK_RE = new RegExp(`^${ACK_UNIT}(?:\\s+${ACK_UNIT})*$`, 'i');

export function shouldAutoAttachInk(text, curFp, lastFp, hasStrokes) {
  if (!hasStrokes) return false;
  const raw = String(text || '').trim();
  if (WORK_REF_RE.test(raw)) return true;
  const norm = raw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (norm && PURE_ACK_RE.test(norm)) return false;
  return Boolean(curFp && curFp !== lastFp);
}

function isCompleteFinalUtterance(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/[.?!…]["'”’)\]]*$/.test(s)) return true;
  return s.split(/\s+/).filter(Boolean).length >= 3;
}

export function createVoiceAutoSendController(opts = {}) {
  const silenceMs = opts.silenceMs ?? 700;
  const finalDelayMs = opts.finalDelayMs ?? 320;
  const shortFinalDelayMs = opts.shortFinalDelayMs ?? Math.max(finalDelayMs, 460);
  const minChars = opts.minChars ?? 2;
  const onSend = opts.onSend || (() => {});
  const onDraftChange = opts.onDraftChange || (() => {});
  const setTimer = opts.setTimer || setTimeout;
  const clearTimer = opts.clearTimer || clearTimeout;

  let active = false;
  let settled = '';
  let interim = '';
  let sent = false;
  let manualEditing = false;
  let timerId = null;

  const clearPending = () => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const getText = () => `${settled}${interim ? ` ${interim}` : ''}`.trim();

  const fireSend = () => {
    clearPending();
    if (!active || manualEditing || sent) return false;
    const text = getText();
    if (text.length < minChars) return false;
    sent = true;
    active = false;
    onSend(text);
    return true;
  };

  return {
    start() {
      clearPending();
      active = true;
      settled = '';
      interim = '';
      sent = false;
      manualEditing = false;
    },
    onSpeechResult(settledDelta, interimText, resultOpts = {}) {
      if (!active || manualEditing || sent) return;
      const cleanSettled = String(settledDelta || '').trim();
      const cleanInterim = String(interimText || '').trim();
      if (resultOpts.replace) {
        settled = cleanSettled;
      } else if (cleanSettled) {
        settled = `${settled} ${cleanSettled}`.trim();
      }
      interim = cleanInterim;
      const full = getText();
      const isFinalTurn = Boolean(resultOpts.replace ? (resultOpts.hasFinal && !cleanInterim && settled) : (cleanSettled && !cleanInterim));
      onDraftChange(full, { final: !cleanInterim && Boolean(settled) });
      clearPending();
      if (full.length >= minChars) {
        const delay = isFinalTurn
          ? (isCompleteFinalUtterance(full) ? finalDelayMs : shortFinalDelayMs)
          : silenceMs;
        timerId = setTimer(() => {
          timerId = null;
          fireSend();
        }, delay);
      }
    },
    onRecognitionEnd() {
      clearPending();
      if (!active || manualEditing || sent) return false;
      return fireSend();
    },
    onManualEdit() {
      manualEditing = true;
      active = false;
      clearPending();
    },
    sendNow() {
      return fireSend();
    },
    cancel() {
      active = false;
      settled = '';
      interim = '';
      sent = false;
      clearPending();
    },
    getText,
    isActive: () => active,
    hasSent: () => sent,
    isManualEditing: () => manualEditing,
  };
}

const SENTENCE_END_RE = /[.!?…]["'”’)\]]*$/;
const CLAUSE_END_RE = /[,;:—–]["'”’)\]]*$/;

export function createGaplessVoicePlayer(opts = {}) {
  const fetchImpl = opts.fetchImpl || ((...args) => globalThis.fetch(...args));
  const speakUrl = opts.speakUrl || '/api/speak';
  const maxConcurrency = Math.max(1, opts.maxConcurrency ?? 3);
  const leadTimeSec = opts.leadTimeSec ?? 0.012;
  const sentenceGapSec = opts.sentenceGapSec ?? 0.050;
  const clauseGapSec = opts.clauseGapSec ?? 0.010;
  const fadeOutMs = opts.fadeOutMs ?? 15;
  const ttsRetryMs = opts.ttsRetryMs ?? 0;
  const onSpeakingChange = opts.onSpeakingChange || (() => {});
  const onPlaybackEnd = opts.onPlaybackEnd || (() => {});
  const onBeforePlay = opts.onBeforePlay || (() => {});
  const onServerUnavailable = opts.onServerUnavailable || (() => {});
  const fallbackSpeak = opts.fallbackSpeak || null;

  let audioCtx = null;
  let masterGain = null;
  let audioUnlocked = false;
  let fallbackAudioEl = null;
  let gen = 0;
  let nextPlayTime = 0;
  let muteUntil = 0;
  let speaking = false;
  let ttsDownAt = 0;
  let activeTurn = null;
  let cancelActiveAudio = null;
  const activeSources = new Set();
  const activeControllers = new Set();

  function setSpeaking(on) {
    const next = Boolean(on);
    if (speaking === next) return;
    speaking = next;
    try { onSpeakingChange(next); } catch {}
  }

  function resolveAudioContextCtor() {
    if (opts.AudioContextCtor) return opts.AudioContextCtor;
    if (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) {
      return window.AudioContext || window.webkitAudioContext;
    }
    if (typeof globalThis !== 'undefined' && (globalThis.AudioContext || globalThis.webkitAudioContext)) {
      return globalThis.AudioContext || globalThis.webkitAudioContext;
    }
    return null;
  }

  function ensureAudioContext() {
    if (audioCtx && audioCtx.state !== 'closed') return audioCtx;
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return null;
    try {
      audioCtx = new Ctor();
      masterGain = audioCtx.createGain();
      if (masterGain?.gain) masterGain.gain.value = 1;
      masterGain.connect(audioCtx.destination);
      return audioCtx;
    } catch {
      audioCtx = null;
      masterGain = null;
      return null;
    }
  }

  function unlock() {
    const ctx = ensureAudioContext();
    if (!ctx) return false;
    try {
      if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && typeof ctx.resume === 'function') {
        const pr = ctx.resume();
        if (pr && typeof pr.catch === 'function') pr.catch(() => {});
      }
      if (!audioUnlocked && typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
        audioUnlocked = true;
        const silent = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = silent;
        src.connect(masterGain || ctx.destination);
        src.start(0);
      }
    } catch {
      // Ignore unlock failures in restricted environments
    }
    return true;
  }

  function decodeBuffer(ctx, arrayBuffer) {
    if (!ctx || typeof ctx.decodeAudioData !== 'function') {
      return Promise.reject(new Error('decodeAudioData unavailable'));
    }
    const copy = typeof arrayBuffer.slice === 'function' ? arrayBuffer.slice(0) : arrayBuffer;
    return new Promise((resolve, reject) => {
      let settled = false;
      const ok = (decoded) => { if (!settled) { settled = true; resolve(decoded); } };
      const fail = (err) => { if (!settled) { settled = true; reject(err || new Error('decode failed')); } };
      try {
        const maybePromise = ctx.decodeAudioData(copy, ok, fail);
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(ok, fail);
        }
      } catch (err) {
        fail(err);
      }
    });
  }

  function clearSourceEntry(entry) {
    if (entry.watchdog) {
      clearTimeout(entry.watchdog);
      entry.watchdog = 0;
    }
    activeSources.delete(entry);
  }

  function stopScheduledWebAudio() {
    const hadSources = activeSources.size > 0;
    const ctx = audioCtx;
    const gainParam = masterGain?.gain;
    const fadeSec = Math.max(0, fadeOutMs / 1000);

    if (ctx && gainParam && hadSources) {
      const now = Number(ctx.currentTime) || 0;
      const stopAt = now + fadeSec;
      const resetAt = stopAt + 0.002;
      try {
        gainParam.cancelScheduledValues?.(now);
        const curVal = typeof gainParam.value === 'number' ? gainParam.value : 1;
        gainParam.setValueAtTime?.(curVal, now);
        gainParam.linearRampToValueAtTime?.(0, stopAt);
        gainParam.setValueAtTime?.(1, resetAt);
      } catch {
        try { gainParam.value = 1; } catch {}
      }
      muteUntil = Math.max(muteUntil, resetAt);
      nextPlayTime = muteUntil;

      for (const entry of [...activeSources]) {
        clearSourceEntry(entry);
        entry.src.onended = () => { try { entry.src.disconnect?.(); } catch {} };
        try {
          entry.src.stop(stopAt);
        } catch {
          try { entry.src.stop(); } catch {}
        }
        entry.resolveEnded?.();
      }
    } else {
      for (const entry of [...activeSources]) {
        clearSourceEntry(entry);
        entry.src.onended = null;
        try { entry.src.stop(); } catch {}
        entry.resolveEnded?.();
      }
      if (ctx && gainParam) {
        const now = Number(ctx.currentTime) || 0;
        if (now >= muteUntil) {
          try {
            gainParam.cancelScheduledValues?.(now);
            gainParam.setValueAtTime?.(1, now);
          } catch {}
        }
      }
    }
  }

  function stop() {
    gen += 1;
    for (const ac of [...activeControllers]) {
      activeControllers.delete(ac);
      try { ac.abort(); } catch {}
    }
    stopScheduledWebAudio();
    if (cancelActiveAudio) {
      const fn = cancelActiveAudio;
      cancelActiveAudio = null;
      try { fn(); } catch {}
    }
    if (activeTurn) {
      const t = activeTurn;
      activeTurn = null;
      t._abortFromStop();
    }
    setSpeaking(false);
  }

  async function fetchAudioBytes(text, signal) {
    if (ttsRetryMs > 0 && ttsDownAt && (Date.now() - ttsDownAt) < ttsRetryMs) {
      return { ok: false, skipped: true };
    }
    const res = await fetchImpl(speakUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({ text, fast: true, inline: true }),
    });
    if (!res || !res.ok) {
      const status = res?.status || 0;
      if (status === 503) {
        if (ttsRetryMs > 0) ttsDownAt = Date.now();
        try { onServerUnavailable(status); } catch {}
      }
      return { ok: false, status };
    }

    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    // 1. Single-RTT inline audio bytes (audio/wav, audio/mpeg, ...)
    if (ct.startsWith('audio/') || ct === 'application/octet-stream') {
      const buf = await res.arrayBuffer();
      if (!buf || !buf.byteLength) return { ok: false, status: res.status };
      return {
        ok: true,
        rawBuffer: buf,
        mime: ct.split(';')[0].trim() || 'audio/wav',
        url: '',
      };
    }

    // 2. Backward-compatible JSON { url } response -> fetch URL bytes for gapless decode
    if (ct.includes('json') || (!ct && typeof res.json === 'function' && typeof res.arrayBuffer !== 'function')) {
      const data = await res.json();
      const url = data?.url || data?.audio || '';
      if (!url) return { ok: false, status: res.status };
      const fallbackMime = url.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav';
      try {
        const audioRes = await fetchImpl(url, { signal });
        if (audioRes && audioRes.ok && typeof audioRes.arrayBuffer === 'function') {
          const buf = await audioRes.arrayBuffer();
          const audioCt = String(audioRes.headers?.get?.('content-type') || '').toLowerCase();
          if (buf && buf.byteLength > 0) {
            return {
              ok: true,
              rawBuffer: buf,
              mime: audioCt.split(';')[0].trim() || fallbackMime,
              url,
            };
          }
        }
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err;
      }
      return { ok: true, rawBuffer: null, mime: fallbackMime, url };
    }

    // 3. Omitted content-type fallback: try arrayBuffer first, then JSON
    if (typeof res.arrayBuffer === 'function') {
      const buf = await res.arrayBuffer();
      if (buf && buf.byteLength > 0) {
        return { ok: true, rawBuffer: buf, mime: 'audio/wav', url: '' };
      }
    }
    if (typeof res.json === 'function') {
      const data = await res.json();
      const url = data?.url || data?.audio || '';
      if (url) return { ok: true, rawBuffer: null, mime: url.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav', url };
    }
    return { ok: false, status: res.status };
  }

  async function playViaAudioElement(item, turn) {
    if (turn.canceled || turn.gen !== gen) return false;
    const elFactory = opts.getAudioEl || (() => {
      if (!fallbackAudioEl && typeof Audio !== 'undefined') {
        fallbackAudioEl = new Audio();
        fallbackAudioEl.preload = 'auto';
        try { fallbackAudioEl.setAttribute?.('playsinline', ''); } catch {}
      }
      return fallbackAudioEl;
    });
    const a = elFactory();
    if (!a) return false;

    let srcUrl = '';
    let revokeUrl = '';
    if (item.rawBuffer && item.rawBuffer.byteLength > 0 && typeof Blob !== 'undefined') {
      const mkUrl = opts.createObjectURL || (typeof URL !== 'undefined' ? URL.createObjectURL?.bind(URL) : null);
      if (mkUrl) {
        try {
          srcUrl = mkUrl(new Blob([item.rawBuffer], { type: item.mime || 'audio/wav' }));
          revokeUrl = srcUrl;
        } catch {
          srcUrl = '';
        }
      }
    }
    if (!srcUrl && item.url) srcUrl = item.url;
    if (!srcUrl) return false;

    const revoker = opts.revokeObjectURL || (typeof URL !== 'undefined' ? URL.revokeObjectURL?.bind(URL) : null);
    const cleanupUrl = () => {
      if (revokeUrl) {
        const u = revokeUrl;
        revokeUrl = '';
        try { revoker?.(u); } catch {}
      }
    };

    return new Promise((resolve) => {
      if (turn.canceled || turn.gen !== gen) {
        cleanupUrl();
        resolve(false);
        return;
      }
      let settled = false;
      let playedEnded = false;
      const finish = (playedOk) => {
        if (settled) return;
        settled = true;
        if (cancelActiveAudio === onCancel) cancelActiveAudio = null;
        try {
          a.removeEventListener('ended', onEnded);
          a.removeEventListener('error', onError);
          a.removeEventListener('pause', onPause);
          a.removeEventListener('abort', onCancel);
        } catch {}
        cleanupUrl();
        if (playedOk) {
          try { onPlaybackEnd(); } catch {}
        }
        resolve(playedOk);
      };
      const onEnded = () => { playedEnded = true; finish(true); };
      const onError = () => finish(false);
      const onPause = () => finish(playedEnded);
      const onCancel = () => {
        try { a.pause(); } catch {}
        finish(false);
      };
      cancelActiveAudio = onCancel;
      try {
        a.addEventListener('ended', onEnded);
        a.addEventListener('error', onError);
        a.addEventListener('pause', onPause);
        a.addEventListener('abort', onCancel);
      } catch {}
      try { onBeforePlay(); } catch {}
      setSpeaking(true);
      a.src = srcUrl;
      let pr;
      try {
        pr = a.play();
      } catch {
        finish(false);
        return;
      }
      if (pr && typeof pr.catch === 'function') {
        pr.catch(() => finish(false));
      }
      if (turn.canceled || turn.gen !== gen) onCancel();
    });
  }

  function createTurn() {
    stop();
    const myGen = gen;
    const items = [];
    let nextFetchIdx = 0;
    let inFlight = 0;
    let playIdx = 0;
    let pumping = false;
    let finished = false;
    let resolved = false;
    let scheduledWebAudioCount = 0;
    let prevEndedSentence = true;
    let turnServerFailed = false;
    const scheduledEntries = new Set();

    let resolveDone;
    const donePromise = new Promise((r) => { resolveDone = r; });

    const settleDone = () => {
      if (resolved) return;
      resolved = true;
      if (activeTurn === turn) activeTurn = null;
      resolveDone();
    };

    const maybeFinish = () => {
      if (resolved) return;
      if (turn.canceled || myGen !== gen) {
        settleDone();
        return;
      }
      if (finished && !pumping && playIdx >= items.length && scheduledEntries.size === 0) {
        if (speaking) {
          try { onPlaybackEnd(); } catch {}
          setSpeaking(false);
        }
        settleDone();
      }
    };

    const startFetch = (item) => {
      if (turn.canceled || myGen !== gen) {
        item.state = 'aborted';
        item.resolveReady();
        return;
      }
      if (turnServerFailed) {
        item.state = 'failed';
        item.resolveReady();
        return;
      }
      inFlight += 1;
      item.state = 'fetching';
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      item.controller = ac;
      if (ac) activeControllers.add(ac);

      (async () => {
        try {
          const res = await fetchAudioBytes(item.text, ac?.signal);
          if (turn.canceled || myGen !== gen || ac?.signal?.aborted) {
            item.state = 'aborted';
            return;
          }
          if (!res.ok) {
            if (res.status === 503) turnServerFailed = true;
            item.state = 'failed';
            return;
          }
          item.rawBuffer = res.rawBuffer || null;
          item.mime = res.mime || 'audio/wav';
          item.url = res.url || '';

          if (item.rawBuffer) {
            const ctx = ensureAudioContext();
            if (ctx) {
              try {
                const decoded = await decodeBuffer(ctx, item.rawBuffer);
                if (turn.canceled || myGen !== gen) {
                  item.state = 'aborted';
                  return;
                }
                if (decoded && typeof decoded.duration === 'number' && decoded.duration > 0) {
                  item.decoded = decoded;
                }
              } catch {
                // Keep item.rawBuffer intact for <audio> blob fallback
              }
            }
          }
          item.state = 'ready';
        } catch (err) {
          if (turn.canceled || myGen !== gen || ac?.signal?.aborted || err?.name === 'AbortError') {
            item.state = 'aborted';
          } else {
            item.state = 'failed';
          }
        } finally {
          if (ac) activeControllers.delete(ac);
          item.controller = null;
          inFlight = Math.max(0, inFlight - 1);
          item.resolveReady();
          kickPrefetch();
        }
      })();
    };

    const kickPrefetch = () => {
      while (!turn.canceled && myGen === gen && inFlight < maxConcurrency && nextFetchIdx < items.length) {
        const item = items[nextFetchIdx++];
        startFetch(item);
      }
    };

    const scheduleWebAudio = async (item) => {
      const ctx = ensureAudioContext();
      if (!ctx || !item.decoded) return false;
      try { onBeforePlay(); } catch {}
      if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && typeof ctx.resume === 'function') {
        let resumeTimer = 0;
        try {
          await Promise.race([
            ctx.resume(),
            new Promise((r) => { resumeTimer = setTimeout(r, 250); }),
          ]);
        } catch {} finally {
          if (resumeTimer) clearTimeout(resumeTimer);
        }
      }
      if (turn.canceled || myGen !== gen) return true;
      if (ctx.state && ctx.state !== 'running') return false;

      const now = Number(ctx.currentTime) || 0;
      const isFirstInTurn = scheduledWebAudioCount === 0;
      if (isFirstInTurn && activeSources.size === 0) {
        nextPlayTime = Math.max(now, muteUntil);
        if (masterGain?.gain && now >= muteUntil) {
          try {
            masterGain.gain.cancelScheduledValues?.(now);
            masterGain.gain.setValueAtTime?.(1, now);
          } catch {}
        }
      }
      const gap = isFirstInTurn ? 0 : item.gapBeforeSec;
      const targetStart = isFirstInTurn ? (now + leadTimeSec) : (nextPlayTime + gap);
      const startAt = Math.max(now + leadTimeSec, muteUntil, targetStart);

      const src = ctx.createBufferSource();
      src.buffer = item.decoded;
      src.connect(masterGain || ctx.destination);

      let resolveEnded;
      const endedPromise = new Promise((r) => { resolveEnded = r; });
      const entry = {
        src,
        startAt,
        duration: item.decoded.duration,
        endedPromise,
        resolveEnded,
        watchdog: 0,
      };

      const onNodeDone = () => {
        if (!scheduledEntries.has(entry)) return;
        scheduledEntries.delete(entry);
        clearSourceEntry(entry);
        try { src.disconnect?.(); } catch {}
        resolveEnded();
        if (!turn.canceled && myGen === gen && scheduledEntries.size === 0) {
          try { onPlaybackEnd(); } catch {}
        }
        maybeFinish();
      };

      src.onended = onNodeDone;
      const waitMs = Math.max(4000, Math.ceil((Math.max(0, startAt - now) + item.decoded.duration) * 1000) + 4000);
      entry.watchdog = setTimeout(onNodeDone, waitMs);
      entry.watchdog?.unref?.();

      activeSources.add(entry);
      scheduledEntries.add(entry);
      scheduledWebAudioCount += 1;
      nextPlayTime = startAt + item.decoded.duration;
      setSpeaking(true);
      try {
        src.start(startAt);
      } catch {
        scheduledEntries.delete(entry);
        clearSourceEntry(entry);
        resolveEnded();
        return false;
      }
      return true;
    };

    const waitForScheduled = async () => {
      if (!scheduledEntries.size) return;
      await Promise.all([...scheduledEntries].map((e) => e.endedPromise));
    };

    const pump = async () => {
      if (pumping) return;
      pumping = true;
      try {
        while (!turn.canceled && myGen === gen && playIdx < items.length) {
          const item = items[playIdx++];
          await item.readyPromise;
          if (turn.canceled || myGen !== gen) return;

          // 1. Primary: sample-accurate gapless WebAudio playback
          if (item.state === 'ready' && item.decoded) {
            const scheduled = await scheduleWebAudio(item);
            if (turn.canceled || myGen !== gen) return;
            if (scheduled) continue;
          }

          // Wait for any already-scheduled WebAudio buffers before switching fallback tier
          await waitForScheduled();
          if (turn.canceled || myGen !== gen) return;

          // 2. Fallback #1: <audio> Blob URL playback when AudioContext decode/resume fails
          if (item.state === 'ready' && (item.rawBuffer || item.url)) {
            const played = await playViaAudioElement(item, turn);
            if (turn.canceled || myGen !== gen) return;
            if (played) continue;
          }

          // 3. Fallback #2: on-device window.speechSynthesis when /api/speak fails or offline
          if (fallbackSpeak) {
            setSpeaking(true);
            try {
              await fallbackSpeak(item.text, { gen: myGen, isCanceled: () => turn.canceled || myGen !== gen });
            } catch {}
            if (turn.canceled || myGen !== gen) return;
          }
        }
      } finally {
        pumping = false;
        if (!turn.canceled && myGen === gen && playIdx < items.length) {
          pump();
        } else {
          maybeFinish();
        }
      }
    };

    const turn = {
      gen: myGen,
      canceled: false,
      enqueue(text, meta = {}) {
        if (turn.canceled || myGen !== gen) return;
        const clean = String(text || '').trim();
        if (!clean) return;
        let gapBeforeSec;
        if (typeof meta.gapSec === 'number') {
          gapBeforeSec = meta.gapSec;
        } else if (meta.isClauseContinuation !== undefined) {
          gapBeforeSec = meta.isClauseContinuation ? clauseGapSec : sentenceGapSec;
        } else {
          gapBeforeSec = prevEndedSentence ? sentenceGapSec : clauseGapSec;
        }
        prevEndedSentence = meta.endsSentence !== undefined
          ? Boolean(meta.endsSentence)
          : (SENTENCE_END_RE.test(clean) && !CLAUSE_END_RE.test(clean));

        let resolveReady;
        const readyPromise = new Promise((r) => { resolveReady = r; });
        items.push({
          index: items.length,
          text: clean,
          gapBeforeSec,
          state: 'pending',
          controller: null,
          decoded: null,
          rawBuffer: null,
          mime: 'audio/wav',
          url: '',
          readyPromise,
          resolveReady,
        });
        kickPrefetch();
        pump();
      },
      finish() {
        finished = true;
        maybeFinish();
      },
      cancel() {
        if (turn.canceled) return;
        turn.canceled = true;
        if (activeTurn === turn) {
          stop();
        } else {
          settleDone();
        }
      },
      _abortFromStop() {
        turn.canceled = true;
        for (const item of items) {
          if (item.controller) {
            try { item.controller.abort(); } catch {}
            item.controller = null;
          }
          if (item.state === 'pending' || item.state === 'fetching') {
            item.state = 'aborted';
            item.resolveReady();
          }
        }
        for (const entry of [...scheduledEntries]) {
          scheduledEntries.delete(entry);
          entry.resolveEnded?.();
        }
        settleDone();
      },
      whenDone: () => donePromise,
    };

    activeTurn = turn;
    return turn;
  }

  function speakChunks(chunks) {
    const turn = createTurn();
    for (const part of chunks || []) {
      if (typeof part === 'string') turn.enqueue(part);
      else if (part && part.text) turn.enqueue(part.text, part);
    }
    turn.finish();
    return turn.whenDone();
  }

  return {
    unlock,
    createTurn,
    speakChunks,
    stop,
    isPlaying: () => speaking || activeSources.size > 0,
    getAudioContext: () => audioCtx,
    getMasterGain: () => masterGain,
    resetBackoff: () => { ttsDownAt = 0; },
  };
}

// ---- tutor UI & hands-free sync mount ---------------------------------------------------------

export function mountTutor(el, opts = {}) {
  const getUnit = opts.getUnit || (() => ({ module: 'MST124', unit: '1', name: '' }));
  const toPNG = opts.toPNG || (() => null);
  let tier = 'medium';
  try { tier = localStorage.getItem(TIER_KEY) || 'medium'; } catch {}

  el.innerHTML = `
    <style>
      .tu { display:flex; flex-direction:column; height:100%; min-height:0; }
      .tu-top { display:flex; align-items:center; gap:6px; padding:8px 10px; border-bottom:1px solid var(--line); flex-wrap:wrap; }
      .tu-title { font:650 11px/1 var(--font); letter-spacing:.08em; text-transform:uppercase; color:var(--text-dim); flex:1; }
      .tu-dial { display:flex; border:1px solid var(--line-2); border-radius:9px; overflow:hidden; background:var(--surface-2); }
      .tu-dial button { min-width:40px; height:30px; background:transparent; color:var(--text-dim); border:0;
                        border-right:1px solid var(--line-2); font:650 11px/1 var(--font); cursor:pointer;
                        transition:background-color var(--fast) var(--ease), color var(--fast) var(--ease); }
      .tu-dial button:last-child { border-right:0; }
      .tu-dial button:hover { background:var(--surface-3); color:var(--text); }
      .tu-dial button[aria-pressed="true"] { background:var(--surface-3); color:#fff; }
      .tu-badge { font:600 10.5px/1 var(--mono); color:var(--text-dim); border:1px solid var(--line-2);
                  border-radius:6px; padding:5px 7px; white-space:nowrap; background:var(--surface-2); margin-right:auto; }
      .tu-mini { min-width:44px; height:30px; padding:0 9px; border-radius:8px; border:1px solid var(--line-2);
                 background:var(--surface-2); color:var(--text-muted); font:650 11px/1 var(--font); cursor:pointer;
                 transition:background-color var(--fast) var(--ease), color var(--fast) var(--ease); }
      .tu-mini:hover { background:var(--surface-3); color:var(--text); }
      .tu-mini[aria-pressed="true"] { background:var(--accent-soft); border-color:var(--accent-line); color:#dfeaff; }
      .tu-mini.is-live,
      .tu-mini[aria-pressed="true"].is-live {
        background:#d8fff0; border-color:#7fe6bb; color:#0a2a1d; font-weight:700;
        box-shadow:0 0 0 2px rgba(127,230,187,.35), 0 0 14px rgba(127,230,187,.45);
      }
      .tu-mini.is-speaking {
        background:#e6f0ff; border-color:#8fb6ff; color:#0b1a33; font-weight:700;
        box-shadow:0 0 0 2px rgba(143,182,255,.35), 0 0 14px rgba(143,182,255,.5);
      }
      .tu-mini[aria-pressed="false"]:not(.is-live):not(.is-speaking) {
        box-shadow:none; background:var(--surface);
        border-color:var(--line-2); color:var(--text-dim); }
      .tu-log { flex:1 1 auto; min-height:0; overflow-y:auto; padding:12px; display:flex; flex-direction:column; gap:10px;
                -webkit-overflow-scrolling:touch; overscroll-behavior:contain; }
      .tu-msg { max-width:92%; padding:10px 12px; border-radius:14px; font:400 13.5px/1.55 var(--font);
                white-space:pre-wrap; word-break:break-word; contain:layout style; }
      .tu-msg.me { align-self:flex-end; background:var(--accent-soft); color:#eaf2ff; border:1px solid var(--accent-line);
                   border-bottom-right-radius:5px; }
      .tu-msg.ai { align-self:flex-start; background:var(--surface-2); color:#dbe3ef; border:1px solid var(--line-2);
                   border-bottom-left-radius:5px; }
      .tu-msg.sys { align-self:center; background:transparent; color:var(--text-dim); font-size:12px; text-align:center; }
      .tu-msg code { background:rgba(0,0,0,.35); padding:1px 5px; border-radius:5px; font:12px var(--mono); }
      .tu-msg b { color:#fff; }
      .tu-empty { margin:auto; text-align:center; color:var(--text-dim); font:500 13px/1.6 var(--font); padding:18px; }
      .tu-voice-bar { display:flex; align-items:center; gap:8px; padding:8px 10px;
                      border-top:1px solid var(--line); background:rgba(20, 26, 36, 0.92);
                      font:500 12.5px/1.35 var(--font); color:#e6f0ff; }
      .tu-voice-bar[hidden] { display:none; }
      .tu-voice-dot { width:9px; height:9px; border-radius:50%; flex:0 0 auto; background:#7fe6bb;
                      box-shadow:0 0 8px rgba(127,230,187,.7); }
      .tu-voice-bar[data-state="thinking"] .tu-voice-dot { background:#f5b544; box-shadow:0 0 8px rgba(245,181,68,.7); }
      .tu-voice-bar[data-state="speaking"] .tu-voice-dot { background:#82aaff; box-shadow:0 0 8px rgba(130,170,255,.8); }
      .tu-voice-bar[data-state="sync"] .tu-voice-dot { background:#a2a2ae; box-shadow:none; }
      .tu-voice-bar[data-state="error"] .tu-voice-dot { background:#f4776d; box-shadow:0 0 8px rgba(244,119,109,.7); }
      .tu-voice-copy { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:2px; }
      .tu-voice-state { font:650 11px/1 var(--font); letter-spacing:.04em; text-transform:uppercase; color:#a9d8c4; }
      .tu-voice-bar[data-state="thinking"] .tu-voice-state { color:#ffd48a; }
      .tu-voice-bar[data-state="speaking"] .tu-voice-state { color:#b9d2ff; }
      .tu-voice-bar[data-state="sync"] .tu-voice-state { color:var(--text-muted); }
      .tu-voice-bar[data-state="error"] .tu-voice-state { color:#ffaba4; }
      .tu-voice-text { font:500 13px/1.35 var(--font); color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .tu-voice-act { flex:0 0 auto; height:30px; padding:0 10px; border-radius:8px; border:1px solid var(--line-2);
                      background:var(--surface-2); color:#fff; font:650 11.5px/1 var(--font); cursor:pointer; }
      .tu-voice-act:hover { background:var(--surface-3); }
      .tu-composer { flex:0 0 auto; border-top:1px solid var(--line); padding:10px; display:flex; flex-direction:column; gap:8px;
                     background:var(--surface-2); }
      .tu-composer textarea { width:100%; min-height:54px; max-height:160px; resize:vertical; box-sizing:border-box;
        background:var(--bg); color:var(--text); border:1px solid var(--line-2); border-radius:10px; padding:10px 11px;
        font:400 14px/1.4 var(--font); }
      .tu-composer textarea:focus { outline:2px solid var(--accent); outline-offset:-1px; }
      .tu-row { display:flex; gap:8px; }
      .tu-row button { flex:1; min-height:42px; border-radius:10px; border:1px solid var(--line-2); background:var(--surface);
        color:var(--text-muted); font:650 13px var(--font); cursor:pointer;
        transition:background-color var(--fast) var(--ease), color var(--fast) var(--ease),
          transform var(--fast) var(--ease); }
      .tu-row button:hover { background:var(--surface-3); color:var(--text); }
      .tu-row button:active:not(:disabled) { transform:scale(0.97); }
      .tu-row button.primary { background:var(--accent); border-color:var(--accent); color:#061225; }
      .tu-row button.primary:hover { filter:brightness(1.08); background:var(--accent); }
      .tu-row button:disabled { opacity:.5; cursor:not-allowed; }
      .tu-send { flex:0 0 96px !important; }
      .tu-typing::after { content:'|'; animation:blink 1s steps(2) infinite; }
      @keyframes blink { 50% { opacity:0 } }
      @media (prefers-reduced-motion: reduce) { .tu-typing::after { animation: none; } }
    </style>
    <div class="tu">
      <div class="tu-top">
        <div class="tu-dial" role="group" aria-label="Thinking level">
          ${TIERS.map(([k, label]) => `<button type="button" data-tier="${k}" aria-pressed="${k === tier}">${label}</button>`).join('')}
        </div>
        <span class="tu-badge" id="tu-badge" role="status" aria-live="polite">—</span>
        <button type="button" class="tu-mini" id="tu-talk" aria-pressed="false" title="Start hands-free voice sync">Talk</button>
        <button type="button" class="tu-mini" id="tu-watch" aria-pressed="false" title="Let it watch the page as you work">Watch</button>
        <button type="button" class="tu-mini" id="tu-speak" aria-pressed="true" title="Speak replies aloud">Speak</button>
      </div>
      <div class="tu-log" id="tu-log" role="log" aria-live="polite" aria-relevant="additions">
        <div class="tu-empty" id="tu-empty">Tap <b>Talk</b> for hands-free voice sync while you write, or ask about this unit below.</div>
      </div>
      <div class="tu-voice-bar" id="tu-voice-bar" data-state="idle" hidden>
        <span class="tu-voice-dot" aria-hidden="true"></span>
        <div class="tu-voice-copy">
          <span class="tu-voice-state" id="tu-voice-state">Listening</span>
          <span class="tu-voice-text" id="tu-voice-text">Speak naturally — sends automatically when you pause.</span>
        </div>
        <button type="button" class="tu-voice-act" id="tu-voice-act" hidden>Send</button>
      </div>
      <div class="tu-composer">
        <textarea id="tu-input" placeholder="Type a question, or tap Talk for hands-free voice sync…" rows="2"></textarea>
        <div class="tu-row">
          <button type="button" id="tu-attach" title="Add a photo or file of your work">Add work</button>
          <button type="button" id="tu-mark">Check my working</button>
          <button type="button" class="primary tu-send" id="tu-send">Send</button>
        </div>
        <input type="file" id="tu-file" accept="image/*,application/pdf" hidden>
      </div>
    </div>`;

  const log = el.querySelector('#tu-log');
  const input = el.querySelector('#tu-input');
  const sendBtn = el.querySelector('#tu-send');
  const markBtn = el.querySelector('#tu-mark');
  const badge = el.querySelector('#tu-badge');
  const empty = el.querySelector('#tu-empty');
  const talkBtn = el.querySelector('#tu-talk');
  const speakBtn = el.querySelector('#tu-speak');
  const watchBtn = el.querySelector('#tu-watch');
  const voiceBar = el.querySelector('#tu-voice-bar');
  const voiceStateEl = el.querySelector('#tu-voice-state');
  const voiceTextEl = el.querySelector('#tu-voice-text');
  const voiceActBtn = el.querySelector('#tu-voice-act');

  const history = [];   // {role:'user'|'assistant', text}
  let loadedUnitKey = '';
  let restoreSeq = 0;

  function setBadge(text) { badge.textContent = text || '—'; }

  // Track sticky-bottom via passive scroll listener so streaming never forces layout reads per frame
  let stickToBottom = true;
  log.addEventListener('scroll', () => {
    stickToBottom = (log.scrollHeight - log.scrollTop - log.clientHeight) < 80;
  }, { passive: true });

  function scrollToBottom() {
    log.scrollTop = log.scrollHeight;
  }

  function showEmpty() {
    if (!log.children.length && empty) log.appendChild(empty);
  }

  function buildContext(unit) {
    const readerPage = opts.getReaderPage?.() ?? window.__bv?.page ?? null;
    return {
      module: unit.module,
      unit: unit.unit,
      name: unit.name,
      ...(readerPage ? { readerPage } : {}),
    };
  }

  function captureWork(lightweight = false) {
    if (lightweight) {
      if (typeof window.__ink?.toTutorImage === 'function') {
        return window.__ink.toTutorImage(640, 0.65);
      }
      if (typeof opts.toTutorImage === 'function') {
        return opts.toTutorImage(640, 0.65);
      }
    }
    if (typeof opts.toTutorImage === 'function') return opts.toTutorImage();
    if (typeof window.__ink?.toTutorImage === 'function') return window.__ink.toTutorImage();
    return toPNG();
  }

  function logRemote(kind, text) {
    if (kind !== 'me' && kind !== 'ai') return;
    const u = getUnit();
    if (!u || !u.module || !u.unit) return;
    fetch('/api/chatlog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ module: u.module, unit: String(u.unit), role: kind, text }),
    }).catch(() => {});
  }

  function createMsgEl(kind, text) {
    const d = document.createElement('div');
    d.className = `tu-msg ${kind}`;
    d.innerHTML = render(text);
    return d;
  }

  function addMsg(kind, text, msgOpts = {}) {
    empty?.remove();
    const d = createMsgEl(kind, text);
    log.appendChild(d);
    if (kind === 'me') stickToBottom = true;
    if (stickToBottom || msgOpts.forceScroll) scrollToBottom();
    if (!msgOpts.silent) logRemote(kind, text);
    return d;
  }

  async function restoreChat(force = false) {
    const u = getUnit();
    if (!u || !u.module || !u.unit) return;
    const key = `${u.module}:${u.unit}`;
    if (!force && key === loadedUnitKey) return;
    loadedUnitKey = key;
    const seq = ++restoreSeq;
    history.length = 0;
    log.innerHTML = '';
    showEmpty();
    try {
      const r = await fetch(`/api/chatlog?module=${encodeURIComponent(u.module)}`
        + `&unit=${encodeURIComponent(u.unit)}&limit=24`);
      if (!r.ok || seq !== restoreSeq) return;
      const d = await r.json();
      if (seq !== restoreSeq) return;
      const msgs = (d.messages || []).filter((m) => m.role === 'me' || m.role === 'ai');
      if (!msgs.length) return;
      const frag = document.createDocumentFragment();
      for (const m of msgs) {
        frag.appendChild(createMsgEl(m.role, m.text));
        history.push({ role: m.role === 'me' ? 'user' : 'assistant', text: m.text });
      }
      frag.appendChild(createMsgEl('sys', `${msgs.length} earlier messages restored from ${u.module}-U${u.unit}.`));
      empty?.remove();
      log.appendChild(frag);
      stickToBottom = true;
      scrollToBottom();
    } catch { /* first run on this unit */ }
  }

  function render(text) {
    const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    return esc(text)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  }

  // Incremental paragraph-level stream renderer: completed paragraphs (\n\n boundaries with
  // balanced inline delimiters) are rendered once into fixed spans so long LaTeX/math answers
  // never re-parse or replace the full bubble DOM on every frame.
  function createStreamBubble(bubble) {
    let committedLen = 0;
    let tailEl = null;
    let initialized = false;

    const isBalanced = (s) => {
      let ticks = 0;
      for (let i = 0; i < s.length; i += 1) if (s.charCodeAt(i) === 96) ticks += 1;
      if (ticks % 2 !== 0) return false;
      const bolds = s.match(/\*\*/g);
      return !bolds || bolds.length % 2 === 0;
    };

    return {
      update(fullText) {
        if (!initialized) {
          initialized = true;
          bubble.textContent = '';
          tailEl = document.createElement('span');
          bubble.appendChild(tailEl);
        }
        const remaining = fullText.slice(committedLen);
        const splitAt = remaining.lastIndexOf('\n\n');
        if (splitAt > 0) {
          const candidate = remaining.slice(0, splitAt + 2);
          if (isBalanced(candidate)) {
            const seg = document.createElement('span');
            seg.innerHTML = render(candidate);
            bubble.insertBefore(seg, tailEl);
            committedLen += candidate.length;
          }
        }
        tailEl.innerHTML = render(fullText.slice(committedLen));
      },
    };
  }

  function setThinking(next) {
    tier = next;
    try { localStorage.setItem(TIER_KEY, tier); } catch {}
    el.querySelectorAll('[data-tier]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tier === tier)));
  }

  el.querySelectorAll('[data-tier]').forEach((b) => b.addEventListener('click', () => setThinking(b.dataset.tier)));

  // ---- unified voice state & shell event emission ---------------------------------------------
  const LAMP = {
    talk: { bg: '#d8fff0', border: '#7fe6bb', colour: '#0a2a1d',
            glow: '0 0 0 2px rgba(127,230,187,.35), 0 0 14px rgba(127,230,187,.45)' },
    sync: { bg: '#e8f5ff', border: '#82aaff', colour: '#0b1a33',
            glow: '0 0 0 2px rgba(130,170,255,.35), 0 0 12px rgba(130,170,255,.4)' },
    speak: { bg: '#e6f0ff', border: '#8fb6ff', colour: '#0b1a33',
             glow: '0 0 0 2px rgba(143,182,255,.35), 0 0 14px rgba(143,182,255,.5)' },
  };

  function paint(btn, spec) {
    if (!spec) {
      btn.style.background = ''; btn.style.borderColor = ''; btn.style.color = '';
      btn.style.boxShadow = ''; btn.style.opacity = ''; btn.style.fontWeight = '';
      return;
    }
    btn.style.background = spec.bg; btn.style.borderColor = spec.border;
    btn.style.color = spec.colour; btn.style.boxShadow = spec.glow;
    btn.style.opacity = '1'; btn.style.fontWeight = '700';
  }

  let syncActive = false;       // true while hands-free voice sync loop is enabled
  let talking = false;          // true while SpeechRecognition or MediaRecorder is capturing audio
  let speakingNow = false;      // true while TTS audio or speechSynthesis is actively speaking
  let live = null;              // optional WebRTC live session
  let liveState = 'off';        // off | connecting | live
  let currentVoiceState = 'idle';
  let lastSyncedInkFp = '';
  let resumeTimer = 0;
  let emptyRestartCount = 0;
  let lastVoiceEndAt = 0;
  let turnSeq = 0;
  const ECHO_GUARD_MS = 220;
  const MAX_EMPTY_RESTARTS = 8;

  function isVoiceActive() {
    return Boolean(syncActive || talking || liveState !== 'off');
  }

  function updateTalkButton() {
    if (liveState !== 'off') {
      talkBtn.classList.add('is-live');
      talkBtn.setAttribute('aria-pressed', 'true');
      paint(talkBtn, LAMP.talk);
      talkBtn.textContent = liveState === 'connecting' ? 'Connecting…' : 'Live';
      talkBtn.title = 'Tap to end live voice';
      return;
    }
    if (syncActive) {
      talkBtn.classList.add('is-live');
      talkBtn.setAttribute('aria-pressed', 'true');
      paint(talkBtn, talking ? LAMP.talk : LAMP.sync);
      talkBtn.textContent = talking ? 'Listening' : (speakingNow ? 'Speaking' : 'In sync');
      talkBtn.title = 'Tap to turn off hands-free voice sync';
      return;
    }
    talkBtn.classList.remove('is-live');
    talkBtn.setAttribute('aria-pressed', 'false');
    paint(talkBtn, null);
    talkBtn.textContent = 'Talk';
    talkBtn.title = 'Start hands-free voice sync';
  }

  function updateVoiceBar(state, heading, detail, actionLabel = '') {
    if (!syncActive && liveState === 'off' && state !== 'error') {
      voiceBar.hidden = true;
      voiceBar.dataset.state = 'idle';
      return;
    }
    voiceBar.hidden = false;
    voiceBar.dataset.state = state;
    voiceStateEl.textContent = heading;
    voiceTextEl.textContent = detail;
    if (actionLabel) {
      voiceActBtn.textContent = actionLabel;
      voiceActBtn.hidden = false;
    } else {
      voiceActBtn.hidden = true;
    }
  }

  function emitVoiceState(state, label) {
    currentVoiceState = state;
    updateTalkButton();
    try {
      window.dispatchEvent(new CustomEvent('study:voice-state', {
        detail: {
          state,
          label: label || '',
          active: isVoiceActive(),
          synced: syncActive,
        },
      }));
    } catch { /* ignore in non-browser contexts */ }
  }

  // ---- speak replies aloud: single-RTT neural TTS (/api/speak fast+inline) + gapless WebAudio --
  // Fallback chain: WebAudio AudioBufferSourceNode -> <audio> Blob URL -> window.speechSynthesis.
  let speakOn = true;
  let lastSaid = '';
  let voiceToken = 0;
  let voiceEl = null;
  let cancelActivePlay = null;
  let audioSessionMode = '';
  let cachedVoices = [];
  let voicesWaited = false;
  let synthUnlocked = false;
  let activeSynthUtterance = null;
  let lastSynthCancelAt = 0;
  const SYNTH_CANCEL_SETTLE_MS = 35;

  function hasSpeechSynthesis() {
    return typeof window !== 'undefined'
      && 'speechSynthesis' in window
      && Boolean(window.speechSynthesis)
      && typeof SpeechSynthesisUtterance !== 'undefined';
  }

  function refreshVoices() {
    if (!hasSpeechSynthesis()) return cachedVoices;
    try {
      const list = window.speechSynthesis.getVoices?.() || [];
      if (list.length) cachedVoices = list;
    } catch { /* ignore */ }
    return cachedVoices;
  }

  if (hasSpeechSynthesis()) {
    refreshVoices();
    try {
      window.speechSynthesis.addEventListener?.('voiceschanged', refreshVoices);
    } catch { /* ignore */ }
  }

  function ensureVoicesReady(timeoutMs = 200) {
    const have = refreshVoices();
    if (have.length || voicesWaited || !hasSpeechSynthesis()) {
      voicesWaited = true;
      return Promise.resolve(have);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        voicesWaited = true;
        clearTimeout(timer);
        try { window.speechSynthesis.removeEventListener?.('voiceschanged', done); } catch {}
        resolve(refreshVoices());
      };
      const timer = setTimeout(done, timeoutMs);
      try {
        window.speechSynthesis.addEventListener?.('voiceschanged', done, { once: true });
      } catch {
        done();
      }
    });
  }

  function setAudioSession(mode) {
    if (audioSessionMode === mode) return;
    audioSessionMode = mode;
    try {
      if (navigator.audioSession) navigator.audioSession.type = mode;
    } catch { /* unsupported browser */ }
  }

  const markSpeaking = (on) => {
    const lit = Boolean(on) && speakOn;
    speakingNow = lit;
    speakBtn.classList.toggle('is-speaking', lit);
    paint(speakBtn, lit ? LAMP.speak : null);
    if (lit) {
      if (syncActive) {
        updateVoiceBar('speaking', 'Speaking · in sync', 'Tap Interrupt to jump in.', 'Interrupt');
      }
      emitVoiceState('speaking', 'Speaking');
    } else if (syncActive && currentVoiceState === 'speaking') {
      emitVoiceState(busy ? 'thinking' : 'sync', busy ? 'Thinking' : 'In sync');
    } else if (!isVoiceActive() && currentVoiceState === 'speaking') {
      emitVoiceState('idle', '');
    } else {
      updateTalkButton();
    }
  };

  function primeSynth() {
    if (!hasSpeechSynthesis()) return;
    refreshVoices();
    if (synthUnlocked) return;
    synthUnlocked = true;
    try {
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) return;
      const u = new SpeechSynthesisUtterance('');
      u.lang = 'en-US';
      u.volume = 0;
      u.rate = 1;
      window.speechSynthesis.speak(u);
    } catch { /* no synth */ }
  }

  speakBtn.addEventListener('click', () => {
    speakOn = !speakOn;
    speakBtn.setAttribute('aria-pressed', String(speakOn));
    if (liveAudio) liveAudio.muted = !speakOn;
    if (!speakOn) {
      stopPlaybackOnly({ forceCancel: true });
      return;
    }
    unlockAudio();
    if (lastSaid) {
      // Speaking lastSaid directly inside the tap gesture unlocks Safari speechSynthesis
      // without issuing a dummy utterance or cancel() right before real speech.
      synthUnlocked = true;
      refreshVoices();
      say(lastSaid);
    } else {
      primeSynth();
    }
  });

  function ensureVoiceEl() {
    if (voiceEl) return voiceEl;
    voiceEl = new Audio();
    voiceEl.preload = 'auto';
    voiceEl.setAttribute('playsinline', '');
    voiceEl.style.display = 'none';
    el.appendChild(voiceEl);
    return voiceEl;
  }

  let toldVoiceFallback = false;
  function noteVoiceFallback() {
    if (toldVoiceFallback) return;
    toldVoiceFallback = true;
    addMsg('sys', 'Voice output is momentarily unavailable.');
  }

  const voicePlayer = createGaplessVoicePlayer({
    maxConcurrency: 3,
    leadTimeSec: 0.012,
    sentenceGapSec: 0.050,
    clauseGapSec: 0.010,
    fadeOutMs: 15,
    ttsRetryMs: 30000,
    getAudioEl: () => ensureVoiceEl(),
    onBeforePlay: () => setAudioSession('playback'),
    onSpeakingChange: (on) => markSpeaking(on),
    onPlaybackEnd: () => { lastVoiceEndAt = Date.now(); },
    onServerUnavailable: () => {
      if (!hasSpeechSynthesis()) noteVoiceFallback();
    },
    fallbackSpeak: async (text, meta) => {
      if (!speakOn || live || meta?.isCanceled?.()) return false;
      if (!hasSpeechSynthesis()) return false;
      const mine = voiceToken;
      if (!refreshVoices().length && !voicesWaited) {
        await ensureVoicesReady(200);
        if (mine !== voiceToken || !speakOn || live || meta?.isCanceled?.()) return false;
      }
      const res = await utter(text, mine, { manageSpeaking: false });
      return Boolean(res && res.ok);
    },
  });

  function unlockAudio() {
    voicePlayer.unlock();
    const a = ensureVoiceEl();
    if (a.dataset.unlocked) return;
    a.dataset.unlocked = '1';
    try {
      a.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
      const pr = a.play();
      if (pr && pr.then) pr.then(() => { try { a.pause(); } catch {} }).catch(() => {});
    } catch { /* no audio available */ }
  }
  ['pointerdown', 'touchstart', 'click'].forEach((ev) =>
    el.addEventListener(ev, () => { unlockAudio(); primeSynth(); },
      { once: true, capture: true, passive: true }));

  function stopPlaybackOnly(stopOpts = {}) {
    const forceCancel = Boolean(stopOpts.forceCancel);
    const hadRealSynth = Boolean(activeSynthUtterance || speakingNow);
    voiceToken += 1;
    voicePlayer.stop();
    if (cancelActivePlay) {
      const fn = cancelActivePlay;
      cancelActivePlay = null;
      fn();
    }
    activeSynthUtterance = null;
    markSpeaking(false);
    const a = voiceEl;
    if (a) {
      try { a.pause(); } catch {}
      try { a.removeAttribute('src'); a.load(); } catch {}
    }
    if (hasSpeechSynthesis()) {
      try {
        // Avoid calling cancel() when idle (or right after a silent gesture-unlock utterance),
        // because iPadOS Safari silently drops the next speak() after an unnecessary cancel().
        if ((hadRealSynth || forceCancel) && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
          window.speechSynthesis.cancel();
          lastSynthCancelAt = Date.now();
        }
      } catch { /* ignore */ }
    }
  }

  function stopVoice() {
    if (live) endLive(true);
    stopPlaybackOnly({ forceCancel: true });
  }

  function stopAllVoice() {
    turnSeq += 1;
    clearResumeTimer();
    syncActive = false;
    emptyRestartCount = 0;
    autoSend.cancel();
    stopListening(true);
    stopVoice();
    updateVoiceBar('idle', '', '');
    emitVoiceState('idle', '');
  }

  function utter(clean, mine, utterOpts = {}) {
    const manageSpeaking = utterOpts.manageSpeaking !== false;
    return new Promise((resolve) => {
      if (!hasSpeechSynthesis()) { resolve({ ok: false, fallback: true }); return; }
      if (mine !== undefined && mine !== voiceToken) { resolve({ ok: true, canceled: true }); return; }

      let done = false;
      let started = false;
      let retryTimer = 0;
      let stallTimer = 0;
      let maxTimer = 0;
      let pollTimer = 0;
      let settleTimer = 0;
      let quietPolls = 0;
      let curUtterance = null;

      const clearTimers = () => {
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = 0; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
        if (stallTimer) { clearTimeout(stallTimer); stallTimer = 0; }
        if (maxTimer) { clearTimeout(maxTimer); maxTimer = 0; }
        if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
      };

      const finished = (result = { ok: true }) => {
        if (done) return;
        done = true;
        clearTimers();
        if (cancelActivePlay === cancelSelf) cancelActivePlay = null;
        if (curUtterance && activeSynthUtterance === curUtterance) {
          activeSynthUtterance = null;
        }
        lastVoiceEndAt = Date.now();
        if (manageSpeaking) markSpeaking(false);
        resolve(result);
      };

      const cancelSelf = () => finished({ ok: true, canceled: true });
      cancelActivePlay = cancelSelf;

      const startPollWatchdog = () => {
        if (pollTimer) return;
        pollTimer = setInterval(() => {
          if (done) { clearTimers(); return; }
          if (mine !== undefined && mine !== voiceToken) { cancelSelf(); return; }
          if (!window.speechSynthesis.speaking && !window.speechSynthesis.pending) {
            quietPolls += 1;
            if (quietPolls >= 2) finished({ ok: true });
          } else {
            quietPolls = 0;
          }
        }, 500);
      };

      const cast = () => {
        if (done) return;
        if (mine !== undefined && mine !== voiceToken) { cancelSelf(); return; }

        let u;
        try {
          u = new SpeechSynthesisUtterance(clean);
        } catch {
          finished({ ok: false, fallback: true });
          return;
        }
        // Keep strong ref while speaking so WebKit GC never drops onend
        curUtterance = u;
        activeSynthUtterance = u;

        const v = pickVoice(refreshVoices());
        if (v) u.voice = v;
        u.lang = (v && v.lang && !/^en_US$/i.test(v.lang)) ? v.lang : 'en-US';
        u.rate = 1.02;
        u.pitch = 1.0;
        u.volume = 1.0;

        setAudioSession('playback');
        markSpeaking(true);

        u.onstart = () => {
          if (done) return;
          started = true;
          markSpeaking(true);
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
          if (stallTimer) { clearTimeout(stallTimer); stallTimer = 0; }
          startPollWatchdog();
        };

        u.onend = () => finished({ ok: true });

        u.onerror = (ev) => {
          const err = String(ev?.error || '').toLowerCase();
          if (err === 'interrupted' || err === 'canceled' || (mine !== undefined && mine !== voiceToken)) {
            finished({ ok: true, canceled: true });
            return;
          }
          finished({ ok: false, fallback: true, error: err || 'error' });
        };

        // Generous upper-bound watchdog so voiceDone can never hang
        const maxMs = Math.max(9000, clean.length * 130 + 5000);
        maxTimer = setTimeout(() => finished({ ok: true, timedOut: true }), maxMs);

        try {
          if (window.speechSynthesis.paused) window.speechSynthesis.resume();
          window.speechSynthesis.speak(u);
        } catch {
          finished({ ok: false, fallback: true });
          return;
        }

        // Watchdog: iOS occasionally stalls the first utterance right after mic capture
        retryTimer = setTimeout(() => {
          retryTimer = 0;
          if (done || started) return;
          if (mine !== undefined && mine !== voiceToken) { cancelSelf(); return; }
          if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
            startPollWatchdog();
            return;
          }
          try {
            if (window.speechSynthesis.paused) window.speechSynthesis.resume();
            window.speechSynthesis.speak(u);
          } catch {
            finished({ ok: false, fallback: true });
            return;
          }
          stallTimer = setTimeout(() => {
            stallTimer = 0;
            if (!done && !started && ((mine !== undefined && mine !== voiceToken) || (!window.speechSynthesis.speaking && !window.speechSynthesis.pending))) {
              finished({ ok: true, timedOut: true });
            }
          }, 2200);
        }, 650);
      };

      // Only wait a tiny ~35ms settle if cancel() actually ran immediately beforehand (new turn / interrupt).
      // Between consecutive sentences of the same reply, cancel() is never called so cast() runs at 0ms.
      const sinceCancel = lastSynthCancelAt ? (Date.now() - lastSynthCancelAt) : SYNTH_CANCEL_SETTLE_MS;
      if (sinceCancel < SYNTH_CANCEL_SETTLE_MS) {
        settleTimer = setTimeout(() => {
          settleTimer = 0;
          cast();
        }, SYNTH_CANCEL_SETTLE_MS - sinceCancel);
        return;
      }
      cast();
    });
  }

  async function say(text) {
    if (!speakOn || live) return;
    const clean = speakable(text);
    if (!clean) return;
    lastSaid = text;
    stopPlaybackOnly();
    const parts = sentenceChunks(clean, 200);
    if (!parts.length) return;
    await voicePlayer.speakChunks(parts);
  }

  function createStreamVoice() {
    stopPlaybackOnly();
    const mine = voiceToken;
    const turn = voicePlayer.createTurn();
    let spokenBuf = '';
    let spokenChars = 0;
    let emittedAny = false;
    let fullReply = '';

    const enqueueSentence = (raw) => {
      if (mine !== voiceToken || !speakOn || live || spokenChars >= 1400) return;
      const clean = speakable(raw);
      if (!clean) return;
      const rawEndsSentence = SENTENCE_END_RE.test(clean) && !CLAUSE_END_RE.test(clean);
      const parts = sentenceChunks(clean, 200);
      for (let i = 0; i < parts.length; i += 1) {
        if (spokenChars >= 1400) break;
        const part = parts[i];
        spokenChars += part.length;
        const isLast = i === parts.length - 1;
        turn.enqueue(part, { endsSentence: isLast ? rawEndsSentence : false });
      }
    };

    return {
      push(token) {
        if (mine !== voiceToken || !speakOn || live) return;
        spokenBuf += token;
        const { sentences, rest } = extractStreamingSentences(spokenBuf, {
          flush: false,
          first: !emittedAny,
          minLen: emittedAny ? 12 : 8,
          firstClauseMinLen: 42,
          maxClauseLen: 180,
        });
        spokenBuf = rest;
        for (const s of sentences) {
          emittedAny = true;
          enqueueSentence(s);
        }
      },
      finish(fullText) {
        fullReply = fullText || '';
        if (mine !== voiceToken || !speakOn || live) {
          turn.cancel();
          return;
        }
        lastSaid = fullReply;
        const { sentences } = extractStreamingSentences(spokenBuf, {
          flush: true,
          minLen: 1,
          firstClauseMinLen: 42,
          maxClauseLen: 180,
        });
        spokenBuf = '';
        for (const s of sentences) enqueueSentence(s);
        turn.finish();
      },
      cancel() {
        turn.cancel();
        if (mine === voiceToken) markSpeaking(false);
      },
      whenDone: () => turn.whenDone(),
    };
  }

  // ---- chat / streaming / abort ---------------------------------------------------------------
  let busy = false;
  let activeController = null;

  function abortActive() {
    if (!busy) return;
    try { activeController?.abort(); } catch {}
    stopPlaybackOnly({ forceCancel: true });
  }

  async function call(endpoint, payload, pending, callOpts = {}) {
    const bubble = addMsg('ai', pending, { silent: true });
    bubble.classList.add('tu-typing');
    sendBtn.disabled = false;
    sendBtn.textContent = 'Stop';
    sendBtn.title = 'Stop response';
    sendBtn.classList.remove('primary');
    markBtn.disabled = true;
    busy = true;
    activeController = new AbortController();
    const t0 = performance.now();
    let rafId = 0;
    let throttleTimer = 0;
    let streamedText = '';
    let voiceDonePromise = Promise.resolve();

    if (callOpts.voice && syncActive) {
      updateVoiceBar('thinking', 'Thinking · in sync', payload.image ? 'Reading your page & replying…' : 'Replying…', 'Interrupt');
      emitVoiceState('thinking', 'Thinking');
    }

    const cancelStreamTimers = () => {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = 0; }
    };

    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: activeController.signal,
        body: JSON.stringify({
          ...payload,
          stream: callOpts.stream !== false,
          thinking: tier,
        }),
      });

      const ct = (r.headers.get('content-type') || '').toLowerCase();
      let d = null;
      let ttft = null;
      let usedStreamVoice = false;

      if (ct.includes('application/json') || !r.body?.getReader) {
        d = await r.json();
      } else {
        const reader = r.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buf = '';
        let answeredBy = '';
        let doneReply = '';
        let errorMsg = '';
        let streamVoice = null;
        const streamBubble = createStreamBubble(bubble);
        const STREAM_INTERVAL_MS = 45;
        let lastFlushAt = 0;
        let lastRenderedLen = 0;

        const flushRender = () => {
          rafId = 0;
          if (streamedText.length === lastRenderedLen) return;
          lastRenderedLen = streamedText.length;
          lastFlushAt = performance.now();
          streamBubble.update(streamedText);
          if (stickToBottom) scrollToBottom();
        };

        const scheduleRender = () => {
          if (rafId || throttleTimer) return;
          const elapsed = performance.now() - lastFlushAt;
          if (lastFlushAt === 0 || elapsed >= STREAM_INTERVAL_MS) {
            rafId = requestAnimationFrame(flushRender);
          } else {
            throttleTimer = setTimeout(() => {
              throttleTimer = 0;
              if (!rafId) rafId = requestAnimationFrame(flushRender);
            }, STREAM_INTERVAL_MS - elapsed);
          }
        };

        const handleLine = (line) => {
          const s = line.trim();
          if (!s) return;
          let msg;
          try { msg = JSON.parse(s); } catch { return; }
          if (typeof msg.t === 'string' && msg.t) {
            if (ttft === null) {
              ttft = (performance.now() - t0) / 1000;
              setBadge(`streaming · ${ttft.toFixed(1)}s`);
              if (speakOn && !live && !callOpts.quiet) {
                streamVoice = createStreamVoice();
                voiceDonePromise = streamVoice.whenDone();
                usedStreamVoice = true;
              }
            }
            streamedText += msg.t;
            scheduleRender();
            streamVoice?.push(msg.t);
          } else if (msg.done) {
            if (typeof msg.reply === 'string') doneReply = msg.reply;
            if (msg.answered_by) answeredBy = msg.answered_by;
          } else if (msg.error) {
            errorMsg = msg.error;
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) handleLine(line);
        }
        buf += decoder.decode();
        if (buf.trim()) handleLine(buf);

        cancelStreamTimers();
        const finalText = doneReply || streamedText;
        if (errorMsg) {
          d = { error: errorMsg };
          streamVoice?.cancel();
        } else {
          d = { reply: finalText, answered_by: answeredBy };
          if (streamVoice && finalText && !(callOpts.quiet && /^\s*(ok|fine|looks (good|right|correct)|nothing)/i.test(finalText))) {
            streamVoice.finish(finalText);
          } else {
            streamVoice?.cancel();
          }
        }
      }

      bubble.classList.remove('tu-typing');
      const totalSec = ((performance.now() - t0) / 1000).toFixed(1);
      const shownSec = ttft !== null ? ttft.toFixed(1) : totalSec;

      if (d.error) {
        bubble.innerHTML = render(`The tutor could not answer: ${d.error}`);
        setBadge('error');
      } else {
        const text = d.reply || '(no reply)';
        if (callOpts.quiet && /^\s*(ok|fine|looks (good|right|correct)|nothing)/i.test(text)) {
          bubble.remove();
        } else {
          bubble.innerHTML = render(text);
          if (stickToBottom) scrollToBottom();
          logRemote('ai', text);
          if (!callOpts.quiet && !usedStreamVoice && speakOn && !live) {
            voiceDonePromise = say(text);
          }
        }
        setBadge(`${d.answered_by || tier} · ${shownSec}s`);
      }
      return { ...d, voiceDone: voiceDonePromise };
    } catch (err) {
      cancelStreamTimers();
      bubble.classList.remove('tu-typing');
      if (err?.name === 'AbortError') {
        bubble.innerHTML = render(streamedText ? `${streamedText}\n\n*(stopped)*` : 'Stopped.');
        setBadge('stopped');
        return null;
      }
      bubble.innerHTML = render(`Network problem: ${err.message}. The page you drew on is still safe — it saves locally.`);
      setBadge('offline');
      return null;
    } finally {
      activeController = null;
      sendBtn.disabled = false;
      sendBtn.textContent = 'Send';
      sendBtn.title = '';
      sendBtn.classList.add('primary');
      markBtn.disabled = false;
      busy = false;
    }
  }

  async function ask(text, askOpts = {}) {
    if (busy) return null;
    const isVoice = Boolean(askOpts.voice);
    const q = (text ?? input.value).trim();
    if (!q) return null;
    if (!isVoice) input.value = '';

    const unit = getUnit();
    let syncedImage = askOpts.image || null;
    if (isVoice && !syncedImage) {
      const { fp, hasStrokes } = computeInkFingerprint(window.__ink, unit);
      if (shouldAutoAttachInk(q, fp, lastSyncedInkFp, hasStrokes)) {
        syncedImage = captureWork(true);
        if (syncedImage) lastSyncedInkFp = fp;
      }
    }

    addMsg('me', syncedImage && isVoice ? `${q}  ·  ✎ page synced` : q);
    history.push({ role: 'user', text: q });
    const payload = {
      messages: history,
      context: buildContext(unit),
      ...(isVoice ? { voice: true } : {}),
      ...(syncedImage ? { image: syncedImage } : {}),
    };
    const d = await call('/api/chat', payload, isVoice ? 'Thinking…' : 'Thinking…', { voice: isVoice });
    if (d?.reply) history.push({ role: 'assistant', text: d.reply });
    return d;
  }

  async function mark() {
    if (busy) return;
    const img = captureWork();
    if (!img) { addMsg('sys', 'Nothing to check yet — draw something first.'); return; }
    const unit = getUnit();
    const { fp } = computeInkFingerprint(window.__ink, unit);
    lastSyncedInkFp = fp;
    addMsg('sys', `Checking ${unit.module} U${unit.unit}${unit.name ? ` · ${unit.name}` : ''}`);
    const d = await call('/api/mark', {
      image: img,
      context: buildContext(unit),
      note: `Handwritten working for ${unit.module} Unit ${unit.unit}${unit.name ? ` (${unit.name})` : ''}. Check it concisely — what's right, first error only, 1–3 sentences.`,
    }, 'Reading your working…');
    if (d?.reply) history.push({ role: 'assistant', text: d.reply });
  }

  sendBtn.addEventListener('click', () => {
    unlockAudio();
    primeSynth();
    if (busy) abortActive(); else ask();
  });
  markBtn.addEventListener('click', () => {
    unlockAudio();
    primeSynth();
    mark();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && busy) {
      e.preventDefault();
      e.stopPropagation();
      abortActive();
    }
  });

  // ---- attach: camera roll, photo of paper, or pasted image -----------------------------------
  const attachBtn = el.querySelector('#tu-attach');
  const fileInput = el.querySelector('#tu-file');
  attachBtn.addEventListener('click', () => { unlockAudio(); fileInput.click(); });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    if (file.type === 'application/pdf') {
      addMsg('sys', 'PDF attached — for now, screenshot the page you are on and send that instead.');
      return;
    }
    const dataUrl = await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.readAsDataURL(file);
    });
    addMsg('me', `📎 photo of my working (${file.name})`);
    const unit = getUnit();
    const d = await call('/api/mark', {
      image: dataUrl,
      context: buildContext(unit),
      note: `Photo of my handwritten working for ${unit.module} Unit ${unit.unit}. Check it concisely — what's right, first error only, 1–3 sentences.`,
    }, 'Reading your photo…');
    if (d?.reply) history.push({ role: 'assistant', text: d.reply });
  });

  el.addEventListener('paste', (e) => {
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (!item) return;
    e.preventDefault();
    const file = item.getAsFile();
    if (!file) return;
    const fr = new FileReader();
    fr.onload = async () => {
      const dataUrl = fr.result;
      addMsg('me', '📎 pasted image');
      const unit = getUnit();
      const d = await call('/api/mark', {
        image: dataUrl,
        context: buildContext(unit),
        note: `Pasted image of my working for ${unit.module} Unit ${unit.unit}. Check it concisely — what's right, first error only, 1–3 sentences.`,
      }, 'Reading your image…');
      if (d?.reply) history.push({ role: 'assistant', text: d.reply });
    };
    fr.readAsDataURL(file);
  });

  // Manual typing always wins over voice auto-send and never gets overwritten
  input.addEventListener('input', () => {
    if (input.value.trim()) {
      autoSend.onManualEdit();
      if (talking) stopListening(true);
    }
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      unlockAudio();
      primeSynth();
      ask();
    }
  });

  // ---- hands-free voice sync: auto-send on pause + auto ink sync + continuous loop ------------
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recog = null;
  let recogToken = 0;
  let recorder = null;
  let vadCleanup = null;
  let chunks = [];

  const clearResumeTimer = () => {
    if (resumeTimer) {
      clearTimeout(resumeTimer);
      resumeTimer = 0;
    }
  };

  const blobToDataUrl = (blob) => new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.readAsDataURL(blob);
  });

  function stopListening(abort = false) {
    recogToken += 1;
    talking = false;
    if (vadCleanup) {
      const fn = vadCleanup;
      vadCleanup = null;
      try { fn(); } catch {}
    }
    if (recog) {
      const r = recog;
      recog = null;
      try { if (abort) r.abort(); else r.stop(); } catch {}
    }
    if (recorder && recorder.state !== 'inactive') {
      const rec = recorder;
      if (abort) rec.onstop = null;
      try { rec.stop(); } catch {}
    }
    updateTalkButton();
  }

  async function handleVoiceUtterance(said) {
    const clean = (said || '').trim();
    if (!clean) return;
    const myTurn = ++turnSeq;
    emptyRestartCount = 0;
    stopListening(false);
    // Give iOS audio session a crisp handoff from mic back to full-bandwidth playback
    setAudioSession('playback');
    updateVoiceBar('thinking', 'Sending · in sync', clean, 'Interrupt');
    emitVoiceState('thinking', 'Thinking');

    const res = await ask(clean, { voice: true });
    if (myTurn !== turnSeq) return;
    if (res?.voiceDone) {
      try { await res.voiceDone; } catch {}
    }
    if (myTurn !== turnSeq) return;
    scheduleResumeListening(res ? ECHO_GUARD_MS : 1200);
  }

  const autoSend = createVoiceAutoSendController({
    silenceMs: 700,
    finalDelayMs: 320,
    shortFinalDelayMs: 460,
    minChars: 2,
    onDraftChange(fullText) {
      if (!syncActive) return;
      if (fullText) {
        updateVoiceBar('listening', 'Listening · auto-send on pause', `"${fullText}"`, 'Send now');
      }
    },
    onSend(text) {
      handleVoiceUtterance(text);
    },
  });

  function scheduleResumeListening(delayMs = ECHO_GUARD_MS) {
    clearResumeTimer();
    if (!syncActive || talking || liveState !== 'off') return;
    if (input.value.trim() && document.activeElement === input) {
      updateVoiceBar('sync', 'In sync · paused while typing', 'Tap Listen when ready to talk.', 'Listen');
      emitVoiceState('sync', 'In sync');
      return;
    }
    const elapsedSinceVoice = Date.now() - lastVoiceEndAt;
    const wait = Math.max(delayMs, elapsedSinceVoice < ECHO_GUARD_MS ? (ECHO_GUARD_MS - elapsedSinceVoice) : 0);
    updateVoiceBar('sync', 'In sync', 'Resuming mic…', '');
    emitVoiceState('sync', 'In sync');
    const myTurn = turnSeq;
    resumeTimer = setTimeout(() => {
      resumeTimer = 0;
      if (myTurn !== turnSeq || !syncActive || busy || speakingNow || talking || liveState !== 'off') return;
      beginListening();
    }, wait);
  }

  function startSpeechRecognition() {
    stopListening(true);
    stopPlaybackOnly({ forceCancel: true });
    const myToken = ++recogToken;
    autoSend.start();

    const r = new SR();
    recog = r;
    r.lang = navigator.language || 'en-US';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;

    let hadError = '';

    r.onresult = (ev) => {
      if (myToken !== recogToken || !syncActive || busy || speakingNow) return;
      // Ignore stale mic buffer within echo-guard window right after speaker stopped
      if (Date.now() - lastVoiceEndAt < ECHO_GUARD_MS) return;
      // Rebuild full final + interim snapshot over 0..results.length so iOS Safari resetting
      // ev.resultIndex to 0 with continuous=true never duplicates already-finalized words.
      let fullFinal = '';
      let fullInterim = '';
      let hasNewFinal = false;
      for (let i = 0; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        const transcript = (res[0]?.transcript || '').trim();
        if (!transcript) continue;
        if (res.isFinal) {
          fullFinal += `${transcript} `;
          if (i >= ev.resultIndex) hasNewFinal = true;
        } else {
          fullInterim += `${transcript} `;
        }
      }
      autoSend.onSpeechResult(fullFinal, fullInterim, { replace: true, hasFinal: hasNewFinal });
    };

    r.onerror = (e) => {
      if (myToken !== recogToken) return;
      const code = e?.error || 'unknown';
      if (code === 'no-speech' || code === 'aborted') return;
      hadError = code;
      if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
        talking = false;
        recog = null;
        autoSend.cancel();
        updateVoiceBar('sync', 'In sync · mic paused', 'Tap Listen to resume microphone.', 'Listen');
        emitVoiceState('sync', 'Tap to talk');
      } else {
        addMsg('sys', `Microphone: ${code}. Tap Talk to retry.`);
        updateVoiceBar('error', 'Mic issue', `${code} — tap Listen to retry.`, 'Listen');
        emitVoiceState('error', 'Mic error');
      }
    };

    r.onend = () => {
      if (myToken !== recogToken) return;
      recog = null;
      talking = false;
      setAudioSession('playback');
      if (hadError) return;
      const didSend = autoSend.onRecognitionEnd();
      if (didSend) return;
      // Nothing was spoken before iOS ended the recognition window: restart cleanly up to cap
      if (syncActive && !busy && !speakingNow) {
        emptyRestartCount += 1;
        if (emptyRestartCount <= MAX_EMPTY_RESTARTS) {
          scheduleResumeListening(320);
        } else {
          updateVoiceBar('sync', 'In sync · standby', 'Quiet for a while — tap Listen to resume.', 'Listen');
          emitVoiceState('sync', 'Standby');
        }
      } else if (!syncActive) {
        emitVoiceState('idle', '');
      }
    };

    try {
      setAudioSession('auto');
      r.start();
      talking = true;
      const hasInk = computeInkFingerprint(window.__ink, getUnit()).hasStrokes;
      updateVoiceBar(
        'listening',
        hasInk ? 'Listening · page synced' : 'Listening · in sync',
        'Speak naturally — sends automatically when you pause.',
        '',
      );
      emitVoiceState('listening', 'Listening');
    } catch {
      recog = null;
      talking = false;
      autoSend.cancel();
      // iOS Safari occasionally requires a fresh tap after backgrounding; keep sync warm cleanly
      updateVoiceBar('sync', 'In sync · tap to speak', 'Tap Listen to start the microphone.', 'Listen');
      emitVoiceState('sync', 'Tap to talk');
    }
  }

  // Fallback for browsers without SpeechRecognition: MediaRecorder with WebAudio VAD auto-stop
  async function startRecorderWithVad() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      syncActive = false;
      addMsg('sys', 'This browser does not support voice input. Use the text box below.');
      emitVoiceState('error', 'No mic');
      return;
    }
    stopListening(true);
    stopPlaybackOnly({ forceCancel: true });
    const myToken = ++recogToken;
    try {
      setAudioSession('play-and-record');
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (myToken !== recogToken || !syncActive) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      const prefer = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
      const mime = prefer.find((t) => MediaRecorder.isTypeSupported?.(t)) || '';
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recorder = rec;
      chunks = [];
      rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };

      // Lightweight AnalyserNode RMS VAD so MediaRecorder also auto-sends on natural pause
      let audioCtx = null;
      let vadTimer = 0;
      let heardSpeech = false;
      let silenceSince = 0;
      const startedAt = Date.now();
      const cleanupVad = () => {
        if (vadTimer) { clearInterval(vadTimer); vadTimer = 0; }
        if (audioCtx) { try { audioCtx.close(); } catch {} audioCtx = null; }
      };
      vadCleanup = () => {
        cleanupVad();
        stream.getTracks().forEach((t) => t.stop());
      };

      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        try {
          audioCtx = new AC();
          const src = audioCtx.createMediaStreamSource(stream);
          const analyser = audioCtx.createAnalyser();
          analyser.fftSize = 1024;
          src.connect(analyser);
          const buf = new Float32Array(analyser.fftSize);
          vadTimer = setInterval(() => {
            if (myToken !== recogToken || rec.state !== 'recording') { cleanupVad(); return; }
            analyser.getFloatTimeDomainData(buf);
            let sum = 0;
            for (let i = 0; i < buf.length; i += 1) sum += buf[i] * buf[i];
            const rms = Math.sqrt(sum / buf.length);
            const now = Date.now();
            if (rms > 0.022) {
              heardSpeech = true;
              silenceSince = 0;
              updateVoiceBar('listening', 'Listening · voice detected', 'Pause when finished to auto-send.', 'Send now');
            } else if (heardSpeech) {
              if (!silenceSince) silenceSince = now;
              else if (now - silenceSince >= 650) {
                cleanupVad();
                try { rec.stop(); } catch {}
              }
            } else if (now - startedAt > 12000) {
              cleanupVad();
              try { rec.stop(); } catch {}
            }
          }, 60);
        } catch {
          cleanupVad();
        }
      }

      rec.onstop = async () => {
        cleanupVad();
        talking = false;
        recorder = null;
        stream.getTracks().forEach((t) => t.stop());
        setAudioSession('playback');
        if (myToken !== recogToken) return;
        const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
        if (!heardSpeech && blob.size < 2400) {
          if (syncActive) scheduleResumeListening(400);
          return;
        }
        updateVoiceBar('thinking', 'Transcribing · in sync', 'Listening to what you said…', 'Interrupt');
        emitVoiceState('thinking', 'Thinking');
        try {
          const r = await fetch('/api/hear', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audio: await blobToDataUrl(blob) }),
          });
          const d = await r.json();
          const text = (d?.text || '').trim();
          if (text) {
            await handleVoiceUtterance(text);
          } else if (syncActive) {
            scheduleResumeListening(400);
          }
        } catch {
          if (syncActive) scheduleResumeListening(600);
        }
      };

      rec.start();
      talking = true;
      updateVoiceBar('listening', 'Listening · in sync', 'Speak naturally — sends automatically when you pause.', 'Send now');
      emitVoiceState('listening', 'Listening');
    } catch (err) {
      syncActive = false;
      talking = false;
      addMsg('sys', `Microphone unavailable: ${err.message}`);
      updateVoiceBar('error', 'Mic unavailable', err.message, '');
      emitVoiceState('error', 'Mic error');
    }
  }

  function beginListening() {
    if (!syncActive || busy || speakingNow || liveState !== 'off') return;
    if (SR) startSpeechRecognition();
    else startRecorderWithVad();
  }

  function bargeInAndListen() {
    turnSeq += 1;
    unlockAudio();
    primeSynth();
    clearResumeTimer();
    emptyRestartCount = 0;
    if (busy) abortActive();
    stopPlaybackOnly({ forceCancel: true });
    if (!syncActive) syncActive = true;
    beginListening();
  }

  function toggleVoiceSync() {
    turnSeq += 1;
    unlockAudio();
    primeSynth();
    if (liveState !== 'off') {
      endLive(true);
      return false;
    }
    if (syncActive) {
      stopAllVoice();
      return false;
    }
    syncActive = true;
    emptyRestartCount = 0;
    if (busy) abortActive();
    stopPlaybackOnly({ forceCancel: true });
    beginListening();
    return true;
  }

  talkBtn.addEventListener('click', toggleVoiceSync);

  voiceActBtn.addEventListener('click', () => {
    unlockAudio();
    primeSynth();
    const state = voiceBar.dataset.state;
    if (state === 'listening') {
      if (SR && autoSend.getText()) {
        autoSend.sendNow();
      } else if (recorder && recorder.state === 'recording') {
        try { recorder.stop(); } catch {}
      }
      return;
    }
    if (state === 'speaking' || state === 'thinking' || state === 'sync' || state === 'error') {
      bargeInAndListen();
    }
  });

  // ---- optional Live Duplex WebRTC (hardened ICE gathering, clean constraints & fallback) -----
  let liveAudio = null;
  const liveCaptions = new Map();

  function setLiveUi(state) {
    liveState = state;
    updateTalkButton();
    if (state === 'connecting') {
      updateVoiceBar('thinking', 'Live voice', 'Connecting full-duplex audio…', '');
      emitVoiceState('thinking', 'Connecting');
    } else if (state === 'live') {
      updateVoiceBar('listening', 'Live voice', 'Full-duplex call active — tap Talk to end.', '');
      emitVoiceState('listening', 'Live');
    } else if (!syncActive) {
      updateVoiceBar('idle', '', '');
      emitVoiceState('idle', '');
    }
  }

  function ensureLiveAudio() {
    if (liveAudio) return liveAudio;
    liveAudio = new Audio();
    liveAudio.autoplay = true;
    liveAudio.setAttribute('playsinline', '');
    liveAudio.style.display = 'none';
    el.appendChild(liveAudio);
    liveAudio.addEventListener('playing', () => markSpeaking(true));
    liveAudio.addEventListener('pause', () => markSpeaking(false));
    liveAudio.addEventListener('ended', () => markSpeaking(false));
    return liveAudio;
  }

  function waitForIceGathering(pc, timeoutMs = 1500) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      };
      const onState = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      pc.addEventListener('icegatheringstatechange', onState);
    });
  }

  function liveCaption(id, source) {
    let c = liveCaptions.get(id);
    if (!c) {
      empty?.remove();
      const d = document.createElement('div');
      d.className = `tu-msg ${source === 'user' ? 'me' : 'ai'} tu-live`;
      log.appendChild(d);
      if (stickToBottom) scrollToBottom();
      c = { source, final: '', interim: '', el: d };
      liveCaptions.set(id, c);
    }
    return c;
  }

  function handleLiveEvent(ev) {
    const t = ev.event_type || '';
    if (t === 'output.transcript.start') {
      liveCaption(ev.transcript_id, ev.source || 'model');
    } else if (t === 'output.transcript.delta') {
      const c = liveCaption(ev.transcript_id, ev.source || 'model');
      if (ev.text) {
        if (ev.transcription_type === 'interim') c.interim = ev.text;
        else { c.final += ev.text; c.interim = ''; }
        c.el.textContent = (c.final + c.interim).trim();
        if (stickToBottom) scrollToBottom();
      }
    } else if (t === 'output.transcript.stop') {
      const c = liveCaptions.get(ev.transcript_id);
      if (!c) return;
      liveCaptions.delete(ev.transcript_id);
      const text = (c.final || c.interim).trim();
      if (!text) { c.el.remove(); return; }
      c.el.innerHTML = render(text);
      logRemote(c.source === 'user' ? 'me' : 'ai', text);
      if (c.source !== 'user') lastSaid = text;
    } else if (t === 'interaction.requires_reconnection') {
      connectLive().catch((err) => {
        addMsg('sys', `Live voice dropped (${err.message}). Switching to hands-free sync.`);
        endLive(false);
        toggleVoiceSync();
      });
    } else if (t === 'interaction.completed') {
      endLive(false);
    } else if (t === 'error') {
      addMsg('sys', `Live voice: ${(ev.error && ev.error.message) || ev.message || 'error'}`);
    }
  }

  async function connectLive() {
    const l = live;
    if (!l) return;
    l.gen += 1;
    const gen = l.gen;
    try { l.dc?.close(); } catch {}
    try { l.pc?.close(); } catch {}
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    });
    l.pc = pc;
    const audio = ensureLiveAudio();
    audio.muted = !speakOn;
    pc.ontrack = (ev) => {
      audio.srcObject = ev.streams[0] || new MediaStream([ev.track]);
      const pr = audio.play();
      if (pr && pr.catch) pr.catch(() => {});
    };
    for (const track of l.stream.getAudioTracks()) pc.addTrack(track, l.stream);
    const dc = pc.createDataChannel('events');
    l.dc = dc;
    dc.onmessage = (e) => { try { handleLiveEvent(JSON.parse(e.data)); } catch {} };
    pc.ondatachannel = (ev) => {
      const ch = ev.channel;
      if (!ch || (ch.label && ch.label !== 'events')) return;
      l.dc = ch;
      ch.onmessage = (e) => { try { handleLiveEvent(JSON.parse(e.data)); } catch {} };
    };
    pc.onconnectionstatechange = () => {
      if (!live || live.gen !== gen) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        addMsg('sys', 'Live voice connection dropped — switching to hands-free voice sync.');
        endLive(false);
        toggleVoiceSync();
      }
    };
    const offer = await pc.createOffer({ offerToReceiveAudio: true });
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 1500);
    if (!live || live.gen !== gen) return;
    const url = `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(l.interactionId)}:webrtc`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': l.authToken },
      body: JSON.stringify({ offer_sdp: pc.localDescription.sdp }),
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); msg = (j.error && j.error.message) || msg; } catch {}
      throw new Error(msg);
    }
    const { answer_sdp: answer } = await res.json();
    if (!answer) throw new Error('no SDP answer from Google');
    if (!live || live.gen !== gen) return;
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
  }

  function endLive(complete = true) {
    const l = live;
    live = null;
    if (l) {
      try { if (complete && l.dc && l.dc.readyState === 'open') l.dc.send(JSON.stringify({ event_type: 'interaction.complete' })); } catch {}
      try { l.dc?.close(); } catch {}
      try { l.pc?.close(); } catch {}
      try { l.stream?.getTracks().forEach((t) => t.stop()); } catch {}
    }
    if (liveAudio) { try { liveAudio.pause(); liveAudio.srcObject = null; } catch {} }
    setAudioSession('playback');
    liveCaptions.clear();
    markSpeaking(false);
    setLiveUi('off');
  }

  async function startLive() {
    if (liveState !== 'off') return;
    unlockAudio();
    primeSynth();
    if (syncActive) stopAllVoice();
    setLiveUi('connecting');
    stopPlaybackOnly({ forceCancel: true });
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') {
        throw new Error('this browser cannot hold a live voice call');
      }
      setAudioSession('play-and-record');
      const r = await fetch('/api/live/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unit: getUnit() }),
      });
      const sess = await r.json();
      if (!r.ok || !sess.interactionId) throw new Error(sess.detail || sess.error || `HTTP ${r.status}`);
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      live = { interactionId: sess.interactionId, authToken: sess.authToken, stream, pc: null, dc: null, gen: 0 };
      await connectLive();
      if (!live) return;
      setLiveUi('live');
      addMsg('sys', `Live voice on — ${sess.model} (${sess.voice}). Tap Talk to end.`);
    } catch (err) {
      endLive(false);
      addMsg('sys', `Live voice unavailable (${err.message}) — using hands-free voice sync.`);
      toggleVoiceSync();
    }
  }

  // ---- let it watch the page while you work ---------------------------------------------------
  let watchTimer = null;
  let lastSeen = '';
  let lastSeenSeq = -1;

  function stopWatch(announce = false) {
    if (!watchTimer) return;
    clearInterval(watchTimer);
    watchTimer = null;
    watchBtn.setAttribute('aria-pressed', 'false');
    if (announce) addMsg('sys', 'Stopped watching.');
  }

  function toggleWatch() {
    if (watchTimer) {
      stopWatch(true);
      return;
    }
    unlockAudio();
    primeSynth();
    lastSeenSeq = -1;
    watchBtn.setAttribute('aria-pressed', 'true');
    addMsg('sys', 'Watching your page. I will stay quiet unless I see a real mistake.');
    watchTimer = setInterval(async () => {
      if (busy || talking || live || syncActive) return;
      const seq = window.__ink?.changeSeq;
      if (typeof seq === 'number' && seq === lastSeenSeq) return;
      const img = captureWork(true);
      if (typeof seq === 'number') lastSeenSeq = seq;
      if (!img || img === lastSeen) return;
      lastSeen = img;
      const unit = getUnit();
      const d = await call('/api/mark', {
        image: img,
        context: buildContext(unit),
        note: `Quiet review of my page for ${unit.module} Unit ${unit.unit}. If the working is fine, reply exactly "OK". If there is a mistake, name it in one sentence and stop.`,
      }, '…', { quiet: true });
      if (d?.reply && !/^\s*(ok|fine)/i.test(d.reply)) say(d.reply);
    }, 9000);
  }
  watchBtn.addEventListener('click', toggleWatch);

  window.addEventListener('study:unit-change', () => {
    lastSeenSeq = -1;
    lastSeen = '';
    lastSyncedInkFp = '';
    restoreChat();
  });

  // Expose for the shell / other modules
  window.studyThinking = { get: () => tier, set: setThinking };
  setThinking(tier);
  setBadge('ready');
  requestAnimationFrame(() => restoreChat());

  return {
    ask,
    mark,
    setThinking,
    stopVoice,
    stopAllVoice,
    stopWatch,
    say,
    isVoiceActive,
    toggleVoiceSync,
    startLive,
  };
}

export default mountTutor;
