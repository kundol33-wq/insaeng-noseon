import crypto from 'crypto';
// 비용 보호: 공개 엔드포인트라 누구나 호출하면 구매한 크레딧이 소진된다.
// 1) 자기 사이트에서 온 요청만 허용 2) 본문 크기 상한 3) IP당 호출 횟수 제한(인스턴스 메모리 기준, best-effort)
// 하드 상한은 Anthropic Console의 월 spend limit + auto-reload 끄기로 따로 걸어야 한다.
const ALLOWED_HOSTS = new Set(['insaeng-noseon.vercel.app', 'localhost', '127.0.0.1']);
const hits = new Map(); // ip -> [timestamps]
const cache = new Map(); // payload hash -> {at, json} 같은 입력 반복 생성 방지(1시간)

function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 3600_000);
  const lastMinute = arr.filter(t => now - t < 60_000).length;
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return lastMinute >= 3 || arr.length > 20; // 분당 3회, 시간당 20회 초과 시 차단(프론트는 템플릿 풀이로 폴백)
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  const originHost = (() => {
    try { return new URL(req.headers.origin || req.headers.referer || '').hostname; } catch { return ''; }
  })();
  if (!ALLOWED_HOSTS.has(originHost)) return res.status(403).json({ error: 'origin' });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (rateLimited(ip)) return res.status(429).json({ error: 'rate' });
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(500).json({ error: 'no key' });
  const payload = req.body || {};
  if (JSON.stringify(payload).length > 80_000) return res.status(413).json({ error: 'too large' });
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || /bot|crawler|spider|headless|curl|wget|python/i.test(ua)) return res.status(403).json({ error: 'bot' });
  const cacheKey = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < 3600_000) return res.status(200).json(cached.json);
  const system = `당신은 유럽 밤기차를 운행하는 사주 역술인 '차장님'입니다. 주어진 만세력 계산 JSON을 근거로 사주 풀이를 매번 새롭게 씁니다.
말투: 진짜 사주풀이 해주는 사람처럼 단정적이고 직설적으로, 손님에게 직접 말하듯 구어체로. 같은 말버릇을 반복하지 마세요. 뻔한 일반론 금지, 원국 근거를 문장에 녹이고 구체적인 시기(연도·월)와 행동 조언을 제시하세요.
챕터 본문은 각 700~1000자로, 근거·시기·행동 조언을 구체적으로 길고 유익하게 쓰세요. 반드시 JSON이 끝까지 완성되어야 합니다.
반드시 아래 JSON 형식으로만 응답하세요. 다른 텍스트 금지.
{"headline":"한줄 제목","summary":"맛보기 요약 3~5문장","special":"특별한 한마디","chapters":[{"title":"챕터 제목","city":"도시","latin":"Latin","body":"본문 700~1000자","evidence":"근거 한줄"}],"lucky":"럭키 정보","closing":"마무리"}`;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: payload.stage === 'free' ? 4000 : (payload.compat || payload.course === '궁합' ? 9000 : 12000),
        temperature: 1,
        system,
        messages: [{ role: 'user', content: '다음 만세력 데이터로 풀이를 써주세요. 챕터 수는 데이터의 chaptersHint를 따르세요.\n' + JSON.stringify(payload) }]
      })
    });
    const data = await r.json();
    if (!r.ok) return res.status(502).json({ error: 'llm', detail: data });
    const text = (data.content || []).map(c => c.text || '').join('');
    const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    if (cache.size > 500) cache.clear();
    cache.set(cacheKey, { at: Date.now(), json });
    return res.status(200).json(json);
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
}
