import crypto from 'crypto';

// 비용 보호: 공개 엔드포인트라 누구나 호출하면 구매한 크레딧이 소진된다.
// 1) 자기 사이트에서 온 요청만 허용 2) 본문 크기·형태 검증(임의 프롬프트 주입 차단)
// 3) 같은 입력은 캐시(6시간)·동시 요청 합치기로 한 번만 생성
// 4) 실제 LLM 호출만 세는 IP당 제한(분당 3회·시간당 12회·하루 30회) + 전체 하루 상한
// 제한 카운터는 인스턴스 메모리 기준(best-effort)이라 콜드스타트·다중 인스턴스에서는
// 초기화될 수 있다. 하드 상한은 Anthropic Console의 월 spend limit + auto-reload 끄기로 따로 건다.
const ALLOWED_HOSTS = new Set(['insaeng-noseon.vercel.app', 'localhost', '127.0.0.1']);
const COURSE_IDS = new Set(['total', 'love', 'money', 'work', 'health', 'newyear', 'compat']);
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
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 24 * 3600_000);
  const lastMinute = arr.filter(t => now - t < 60_000).length;
  const lastHour = arr.filter(t => now - t < 3600_000).length;
  if (lastMinute >= 3 || lastHour >= 12 || arr.length >= 30) {
    hits.set(ip, arr);
    return true;
  }
  arr.push(now);
  hits.set(ip, arr);
  evictOldest(hits, 5000);
  return false;
}

function globalCapReached() {
  const key = new Date().toISOString().slice(0, 10);
  if (globalDay.key !== key) globalDay = { key, count: 0 };
  if (globalDay.count >= DAILY_LLM_CAP) return true;
  globalDay.count += 1;
  return false;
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
  if (stage === 'full' && (course.chapters.length < 1 || course.chapters.length > 6)) return null;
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
    partner: isCompat ? payload.partner : null,
    compat: isCompat ? payload.compat : null,
    cityMatch: Array.isArray(payload.cityMatch) ? payload.cityMatch.slice(0, 3) : [],
  };
  return clean;
}

const SYSTEM = `당신은 유럽 밤기차를 운행하는 사주 역술인 '차장님'입니다. 주어진 만세력 계산 JSON을 근거로 사주 풀이를 씁니다.
말투: 진짜 사주풀이 해주는 사람처럼 단정적이고 직설적으로, 손님에게 직접 말하듯 구어체로. 같은 말버릇을 반복하지 마세요. 뻔한 일반론 금지, 원국 근거를 문장에 녹이고 구체적인 시기(연도·월)와 행동 조언을 제시하세요.
챕터 본문은 각 700~1000자로, 근거·시기·행동 조언을 구체적으로 길고 유익하게 쓰세요.
데이터의 stage와 output.format이 지정한 필드만 쓰세요. 지정되지 않은 필드(headline·summary·special·closing·lucky 등)는 만들지 마세요. 그만큼 출력이 짧아집니다.
반드시 JSON 하나로만 응답하세요. 다른 텍스트 금지. JSON이 끝까지 완성되어야 합니다.`;

async function generate(clean, key) {
  const chapterCount = clean.course.chapters.length;
  // 분량 규격(챕터 700~1000자)에 맞춘 상한. 과하게 잡으면 모델이 그만큼 채워 쓴다.
  const maxTokens = clean.stage === 'free' ? 3000 : Math.min(10000, chapterCount * 1500 + 700);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 150_000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: maxTokens,
        temperature: 1,
        system: SYSTEM,
        messages: [{ role: 'user', content: '다음 만세력 데이터로 풀이를 써주세요. 챕터 수는 데이터의 chaptersHint를 따르세요.\n' + JSON.stringify(clean) }],
      }),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data) {
      console.error('anthropic error', r.status, data && data.error && data.error.type);
      throw new Error('llm');
    }
    if (data.stop_reason === 'max_tokens') console.error('anthropic truncated at max_tokens', maxTokens);
    const text = (data.content || []).map(c => c.text || '').join('');
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  } finally {
    clearTimeout(timer);
  }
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
  if (rateLimited(ip) || globalCapReached()) return res.status(429).json({ error: 'rate' });

  const job = generate(clean, key);
  inflight.set(cacheKey, job);
  try {
    const json = await job;
    cache.set(cacheKey, { at: Date.now(), json });
    evictOldest(cache, 500);
    return res.status(200).json(json);
  } catch (e) {
    console.error('reading failed', e && e.message);
    return res.status(502).json({ error: 'llm' });
  } finally {
    inflight.delete(cacheKey);
  }
}
