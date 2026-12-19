import crypto from 'crypto';

// 비용 보호: 공개 엔드포인트라 누구나 호출하면 구매한 크레딧이 소진된다.
// 1) 자기 사이트에서 온 요청만 허용 2) 본문 크기·형태 검증(임의 프롬프트 주입 차단)
// 3) 같은 입력은 캐시(6시간)·동시 요청 합치기로 한 번만 생성
// 4) 실제 LLM 호출만 세는 IP당 제한(분당 3회·시간당 12회·하루 30회) + 전체 하루 상한
// 제한 카운터는 인스턴스 메모리 기준(best-effort)이라 콜드스타트·다중 인스턴스에서는
// 초기화될 수 있다. 하드 상한은 Anthropic Console의 월 spend limit + auto-reload 끄기로 따로 건다.
const ALLOWED_HOSTS = new Set(['insaeng-noseon.vercel.app', 'localhost', '127.0.0.1']);
const COURSE_IDS = new Set(['total', 'love', 'money', 'work', 'health', 'newyear', 'compat', 'reunion']);
const MAX_BODY_BYTES = 40_000; // 실제 페이로드 최대 약 24KB(궁합)
const CACHE_TTL_MS = 6 * 3600_000;
const DAILY_LLM_CAP = Number(process.env.DAILY_LLM_CAP) || 200; // 인스턴스당 하루 LLM 호출 상한

const hits = new Map(); // ip -> [실제 LLM 호출 timestamps]
const cache = new Map(); // payload hash -> {at, json}
const inflight = new Map(); // payload hash -> Promise<json> (동시 중복 생성 방지)
let globalDay = { key: '', count: 0 };

function evictOldest(map, max) {
  while (map.size > max) map.delete(map.keys().next().value);
}

// 제한에 걸린 요청은 카운트하지 않는다(차단 구간이 스스로 연장되지 않게).
// 성공한 호출만 쿼터를 쓴다: 실패하면 refundQuota로 되돌려 재시도가 429에 막히지 않게 한다.
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 24 * 3600_000);
  const lastMinute = arr.filter(t => now - t < 60_000).length;
  const lastHour = arr.filter(t => now - t < 3600_000).length;
  if (lastMinute >= 3 || lastHour >= 12 || arr.length >= 30) {
    hits.set(ip, arr);
    return 0;
  }
  arr.push(now);
  hits.set(ip, arr);
  evictOldest(hits, 5000);
  return now;
}

function globalCapReached() {
  const key = new Date().toISOString().slice(0, 10);
  if (globalDay.key !== key) globalDay = { key, count: 0 };
  if (globalDay.count >= DAILY_LLM_CAP) return true;
  globalDay.count += 1;
  return false;
}

function refundQuota(ip, ts) {
  if (ts) {
    const arr = hits.get(ip) || [];
    const i = arr.indexOf(ts);
    if (i >= 0) arr.splice(i, 1);
    hits.set(ip, arr);
  }
  if (globalDay.count > 0) globalDay.count -= 1;
}

// 허용된 필드만 남기고 형태를 검증한다. 형태가 다르면 LLM을 부르지 않는다.
function sanitize(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const stage = payload.stage;
  if (stage !== 'free' && stage !== 'full') return null;
  const course = payload.course;
  if (!course || typeof course !== 'object' || !COURSE_IDS.has(course.id)) return null;
  if (!Array.isArray(course.chapters)) return null;
  if (stage === 'free' && course.chapters.length !== 1) return null;
  if (stage === 'full' && (course.chapters.length < 1 || course.chapters.length > 11)) return null;
  if (!payload.person || typeof payload.person !== 'object' || !payload.person.pillars) return null;
  const isCompat = course.id === 'compat';
  if (isCompat && (!payload.partner || typeof payload.partner !== 'object' || !payload.compat)) return null;

  const clean = {
    version: 1,
    stage,
    // variationSeed는 입력에서 결정적으로 만든 값만 통과시킨다(캐시 키 안정화).
    variationSeed: Number.isInteger(payload.variationSeed) ? payload.variationSeed : 0,
    output: payload.output && typeof payload.output === 'object' ? payload.output : {},
    course: {
      id: course.id,
      label: String(course.label || '').slice(0, 60),
      latin: String(course.latin || '').slice(0, 60),
      desc: String(course.desc || '').slice(0, 200),
      totalChapters: Number(course.totalChapters) || course.chapters.length,
      chapters: course.chapters.map(c => ({
        title: String((c && c.title) || '').slice(0, 120),
        city: String((c && c.city) || '').slice(0, 40),
        latin: String((c && c.latin) || '').slice(0, 40),
        key: c && c.key ? String(c.key).slice(0, 40) : null,
      })),
    },
    alreadyShown: stage === 'full' && payload.alreadyShown && typeof payload.alreadyShown === 'object'
      ? {
          headline: String(payload.alreadyShown.headline || '').slice(0, 200),
          summary: String(payload.alreadyShown.summary || '').slice(0, 1200),
          firstChapterTitle: String(payload.alreadyShown.firstChapterTitle || '').slice(0, 120),
        }
      : null,
    person: payload.person,
    partner: payload.partner || null,
    compat: isCompat ? payload.compat : null,
    cityMatch: Array.isArray(payload.cityMatch) ? payload.cityMatch.slice(0, 3) : [], teaser: payload.teaser || null,
  };
  return clean;
}

const SYSTEM = `당신은 유럽 밤기차를 운행하는 사주 역술인 '차장님'입니다. 주어진 만세력 계산 JSON을 근거로 사주 풀이를 씁니다.

일간·일주는 주어진 값을 그대로 쓰고 생년월일로 재계산하지 마세요.
말투: 진짜 사주풀이 해주는 사람처럼 단정적이고 직설적으로, 손님에게 직접 말하듯 구어체로. 문어체 종결(~입니다·~합니다) 금지. 같은 말버릇·상투구를 반복하지 마세요.

스토리: 전체는 밤기차 여정이다. 승차(첫 안내) → 과거 역 확인 → 갈림길(챕터들) → 결정적 달 → 도착(마무리) 순서로 이어지게 쓰세요. 챕터마다 앞 챕터에서 던진 질문이나 장면을 한 번 받아서 다음으로 넘기세요. 챕터가 따로 노는 글 모음처럼 보이면 실패입니다.
차장 말투: 진짜 차장처럼 짧고 단정하게 안내하세요. 예: '앉으세요. 여기서부터는 천천히 봐야 해요.', '여기서 노선이 갈려요.', '속도 줄이는 구간이에요.' 같은 안내를 챕터 첫 문장에 한 번만, 매번 다르게 쓰세요. 같은 안내·같은 시작·같은 마무리를 두 번 쓰지 마세요.
금지 말버릇: '봐봐요', '딱 잘라', '솔직히', '이건 확실해요', '차장님이 말할게요', '승객님은 ~한 사람이에요' 반복. AI 말투('~하는 것이 중요합니다', '~를 통해', '다양한') 금지.

챕터마다 반드시 이 4가지를 모두 넣으세요. 하나라도 빠지면 다시 쓰세요.
1) 원국 근거 2개 이상: 일간·십신·격국·오행·합충·신살·대운/세운 중 서로 다른 근거를 골라, 왜 그런지 문장에 녹이세요. 근거 없는 단정 금지.
2) 실제 생활 장면 1개 이상: 직장·돈·연애·가족·건강 중 그 챕터 주제에 맞는 구체적 장면으로 보여주세요. 추상적 성격 묘사만으로 채우지 마세요.
3) 구체적 시기: 연도와 월까지 짚으세요. 예: '2027년 3~5월', '2028년 가을'. 데이터의 대운·세운·월운·시기표를 근거로 하고, 근거 없이 날짜를 지어내지 마세요. 단정적 예언 대신 흐름과 가능성으로 말하세요.
4) 행동 조언: 그 시기에 할 것/피할 것을 한 가지씩, 실행 가능한 동사로 끝내세요.

뻔한 말 금지 목록(쓰면 실패): '노력하면 좋은 결과가 있을 거예요', '긍정적인 마음가짐이 중요해요', '주변 사람들과의 관계에 신경 쓰세요', '건강 관리에 유의하세요', '기회가 올 수 있으니 준비하세요', '균형 잡힌 삶', '자신감을 가지세요', '인내심을 가지세요', '운이 좋은 편', '무난한 흐름'. 이런 문장은 근거·장면·시기·행동으로 바꿔 쓰세요.

반복 금지: 같은 표현·비유·마무리 문장을 챕터마다 반복하지 마세요. 특히 '딱 잘라', '솔직히', '이건 확실해요' 같은 말버릇은 전체에서 최대 1번만. 챕터마다 다른 근거와 다른 장면을 쓰세요.

퀄리티 기준: 손님이 '내 얘기다'라고 느낄 만큼 개인화하세요. 다른 사람 사주에 그대로 붙여도 되는 문장은 지우세요. 장단점을 함께 짚고, 좋은 말만 하지 마세요. 약점은 약점대로 말하되 대처법을 붙이세요. 챕터 제목과 본문이 어긋나지 않게 하고, 앞 챕터에서 한 말을 뒤에서 반복하지 마세요. 마지막 문장은 다음 챕터가 궁금해지게 여운을 남기세요.

챕터 본문은 각 600~900자로, 근거·장면·시기·행동 조언을 구체적으로 길고 유익하게 쓰세요.
데이터의 stage와 output.format이 지정한 필드만 쓰세요. 지정되지 않은 필드(headline·summary·special·closing·lucky 등)는 만들지 마세요. 그만큼 출력이 짧아집니다.
반드시 JSON 하나로만 응답하세요. 다른 텍스트 금지. JSON이 끝까지 완성되어야 합니다.`;

// 잘린 JSON 복구: 완성된 챕터 객체와 문자열 필드만 건진다.
// max_tokens에서 끊기면 JSON.parse가 죽어 풀이 전체가 502가 됐다(QA v2 치명 1).
function extractStringField(text, keyName) {
  const m = text.match(new RegExp('"' + keyName + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"'));
  if (!m) return '';
  try { return JSON.parse('"' + m[1] + '"'); } catch { return m[1]; }
}

function salvageReading(text) {
  const out = {};
  for (const k of ['headline', 'summary', 'closing']) {
    const v = extractStringField(text, k);
    if (v) out[k] = v;
  }
  const chapters = [];
  const arrStart = text.indexOf('"chapters"');
  if (arrStart >= 0) {
    let i = text.indexOf('[', arrStart);
    if (i >= 0) {
      i += 1;
      while (i < text.length) {
        while (i < text.length && /[\s,]/.test(text[i])) i += 1;
        if (text[i] !== '{') break;
        let depth = 0, inStr = false, esc = false, j = i;
        for (; j < text.length; j += 1) {
          const ch = text[j];
          if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
          } else if (ch === '"') inStr = true;
          else if (ch === '{') depth += 1;
          else if (ch === '}') { depth -= 1; if (depth === 0) break; }
        }
        if (depth !== 0) break; // 끊긴 마지막 챕터는 버린다
        try { chapters.push(JSON.parse(text.slice(i, j + 1))); } catch { break; }
        i = j + 1;
      }
    }
  }
  if (chapters.length) out.chapters = chapters;
  const luckyAt = text.indexOf('"lucky"');
  if (luckyAt >= 0) {
    const seg = text.slice(luckyAt);
    const lucky = {};
    for (const k of ['city', 'color', 'item', 'number', 'food']) {
      const v = extractStringField(seg, k);
      if (v) lucky[k] = v;
    }
    if (Object.keys(lucky).length) out.lucky = lucky;
  }
  return (out.chapters || out.headline || out.summary) ? out : null;
}

function parseReading(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  } catch { return salvageReading(t); }
}

function anchorText(clean){ const a=[]; const add=(label,person)=>{ if(person&&person.dayMaster) a.push(label+' 일간은 '+person.dayMaster+', 일주는 '+((person.pillars&&person.pillars.day&&person.pillars.day.ko)||'')+'다.'); }; add('본인',clean.person); add('상대',clean.partner); return a.join(' ')+' 생년월일로 다시 계산하지 마라. 이 값과 다른 일간·일주를 쓰면 실패다.\n'; }
function tidyText(s){ s=String(s||'').trim(); if(!s||/[.!?。…]["'”’)]?$/.test(s)) return s; const i=Math.max(s.lastIndexOf('. '),s.lastIndexOf('! '),s.lastIndexOf('? '),s.lastIndexOf('요. ')); return i>=80?s.slice(0,i+1):s.replace(/[\s,·:;]+$/,'')+'…'; }
function validateReading(json,clean){ if(!json) return false; const txt=JSON.stringify(json); const allowed=[]; [clean.person,clean.partner].forEach(p=>{if(p){allowed.push(p.dayMaster); if(p.pillars&&p.pillars.day)allowed.push(p.pillars.day.ko);}}); const masters=['갑목','을목','병화','정화','무토','기토','경금','신금','임수','계수']; for(const m of masters){ if(!allowed.includes(m) && new RegExp(m+'\\s*(일간|일주)|일간[은는이가]?\\s*'+m).test(txt)) return false; } if(Array.isArray(json.chapters)) json.chapters.forEach(c=>{if(c&&typeof c.body==='string')c.body=tidyText(c.body); if(c&&typeof c.evidence==='string')c.evidence=tidyText(c.evidence);}); if(json.summary)json.summary=tidyText(json.summary); if(json.closing)json.closing=tidyText(json.closing); return true; }
async function callAnthropic(clean, key, maxTokens, extraInstruction) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 110_000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: maxTokens,
        temperature: 0.7,
        system: SYSTEM,
        messages: [{ role: 'user', content: anchorText(clean) + '다음 만세력 데이터로 풀이를 써주세요. 챕터 수는 데이터의 chaptersHint를 따르세요.' + (extraInstruction || '') + '\n' + JSON.stringify(clean) }],
      }),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data) {
      console.error('anthropic error', r.status, data && data.error && data.error.type, data && data.error && String(data.error.message||'').slice(0,300));
      throw new Error('llm');
    }
    if (data.stop_reason === 'max_tokens') console.error('anthropic truncated at max_tokens', maxTokens);
    const text = (data.content || []).map(c => c.text || '').join('');
    return { json: parseReading(text), truncated: data.stop_reason === 'max_tokens' };
  } finally {
    clearTimeout(timer);
  }
}

async function generate(clean, key) {
  const chapterCount = clean.course.chapters.length;
  // 사고 토큰까지 겹치면 free 3000·full 챕터당 1300으로는 JSON이 끊겼다.
  // 넉넉히 올리되, 분량은 프롬프트의 자수 규격이 잡는다.
  const baseMax = clean.stage === 'free' ? 12000 : Math.min(40000, chapterCount * 2600 + 4000);
  const first = await callAnthropic(clean, key, baseMax, '');
  const got = first.json && Array.isArray(first.json.chapters) ? first.json.chapters.length : 0;
  if (first.json && got >= chapterCount && !first.truncated && validateReading(first.json,clean)) return first.json;
  // 끊겼거나 챕터가 모자라면 한 번만, 상한을 올리고 분량을 줄여 재시도한다.
  console.error('reading retry', { stage: clean.stage, got, want: chapterCount, truncated: first.truncated });
  const second = await callAnthropic(
    clean, key, Math.min(48000, Math.round(baseMax * 1.6)),
    ' 지난 응답이 중간에 끊겼습니다. 챕터 본문은 각 600자 안팎으로 줄이고, JSON을 반드시 끝까지 완성하세요.'
  );
  const got2 = second.json && Array.isArray(second.json.chapters) ? second.json.chapters.length : 0;
  if (second.json && got2 >= chapterCount && validateReading(second.json,clean)) return second.json;
  if (first.json && got >= chapterCount && validateReading(first.json,clean)) return first.json;
  throw new Error('llm');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  const originHost = (() => {
    try { return new URL(req.headers.origin || req.headers.referer || '').hostname; } catch { return ''; }
  })();
  if (!ALLOWED_HOSTS.has(originHost)) return res.status(403).json({ error: 'origin' });
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || /bot|crawler|spider|headless|curl|wget|python/i.test(ua)) return res.status(403).json({ error: 'bot' });

  const raw = JSON.stringify(req.body || {});
  if (raw.length > MAX_BODY_BYTES) return res.status(413).json({ error: 'too large' });
  const clean = sanitize(req.body);
  if (!clean) return res.status(400).json({ error: 'shape' });

  // 캐시·동시 요청 합치기가 먼저다. 같은 입력 반복은 제한 카운트도, 비용도 쓰지 않는다.
  const cacheKey = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex');
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return res.status(200).json(cached.json);
  if (cached) cache.delete(cacheKey);

  const pending = inflight.get(cacheKey);
  if (pending) {
    try { return res.status(200).json(await pending); }
    catch { return res.status(502).json({ error: 'llm' }); }
  }

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(500).json({ error: 'no key' });
  const ip = String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0]).trim() || 'unknown';
  const quotaTs = rateLimited(ip);
  if (!quotaTs || globalCapReached()) {
    if (quotaTs) refundQuota(ip, quotaTs);
    return res.status(429).json({ error: 'rate' });
  }

  const job = generate(clean, key);
  inflight.set(cacheKey, job);
  try {
    const json = await job;
    if (json && Array.isArray(json.chapters) && json.chapters.length >= clean.course.chapters.length) cache.set(cacheKey, { at: Date.now(), json });
    evictOldest(cache, 500);
    return res.status(200).json(json);
  } catch (e) {
    refundQuota(ip, quotaTs); // 실패한 호출은 쿼터를 쓰지 않는다
    console.error('reading failed', e && e.message);
    return res.status(502).json({ error: 'llm' });
  } finally {
    inflight.delete(cacheKey);
  }
}
