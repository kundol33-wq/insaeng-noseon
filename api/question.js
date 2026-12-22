
// 추가 질문 3회용 엔드포인트. reading.js와 같은 비용 보호를 적용한다.
// 1) 자기 사이트에서 온 요청만 2) 질문 길이·형태 검증 3) IP당 제한 + 전체 하루 상한
// 횟수 3회 제한은 프론트(localStorage)가 맡고, 서버는 남용 상한만 건다.
const ALLOWED_HOSTS = new Set(['insaeng-noseon.vercel.app', 'localhost', '127.0.0.1']);
const MAX_BODY_BYTES = 32_000;
const DAILY_LLM_CAP = Number(process.env.DAILY_QUESTION_CAP) || 200;

const COURSE_IDS = new Set(['total','love','money','work','health','newyear','compat','reunion','solo']);

// 결제 검증 자리. PG 연동 전에는 무조건 거부한다(fail-closed).
// 연동할 때 포트원 API로 orderId 주문의 완료 상태·금액·상품을 대조한다.
async function verifyPayment(payment, expected) {
  if (process.env.PAYMENTS_LIVE !== 'true') return false;
  if (!payment || !payment.orderId || !payment.restoreToken) return false;
  // TODO(PG 연동): 포트원 결제 조회 API로 주문 검증 구현 전까지는 거부한다.
  return false;
}

// 입력 화이트리스트: askPersonPayload 필드만, 문자열·배열 길이 제한.
const PERSON_KEYS = new Set([
  'name','gender','age','birthLabel','mbti','blood','dayMaster','dayElement',
  'dayMasterNickname','dayMasterTrait','pillars','elements','strongest','weakest',
  'strength','supportElement','gisin','tenGodScores','dominantTenGod','secondTenGod',
  'gyeok','twelveStages','relations','sinsal','patterns','daeun','yearly','monthly',
  'currentSignal','forecast','badLuck','partner',
  'year','month','day','hour','ko','hanja','stemElement','branchElement',
  'tenGodStem','tenGodBranch','hiddenStems','label','period','termName','pillar',
  'startAge','endAge','startYear','current','task','text','advice','type','positions',
  'domains','yeokma','dohwa','hwagae','guiin','worstYear','secondYear','thisYear',
  'nextYear','cautionMonths','level','score','signals','avoid','buffers','samjae',
  'when','domain','weight','name2',
  'element','percent','tg','w','event','비견','겁재','식신','상관','편재','정재','편관','정관','편인','정인','비겁','식상','재성','관성','인성',
]);
function cleanValue(v, depth) {
  if (depth > 6) return null;
  if (typeof v === 'string') return v.slice(0, 300);
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean' || v === null) return v;
  if (Array.isArray(v)) return v.slice(0, 16).map(x => cleanValue(x, depth + 1));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (PERSON_KEYS.has(k)) out[k] = cleanValue(val, depth + 1);
    }
    return out;
  }
  return null;
}

const hits = new Map();
let globalDay = { key: '', count: 0 };

// 성공한 호출만 쿼터를 쓴다. 실패하면 refundQuota로 되돌린다.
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
  while (hits.size > 5000) hits.delete(hits.keys().next().value);
  return now;
}

function refundQuota(ip, ts, refundGlobal = true) {
  if (ts) {
    const arr = hits.get(ip) || [];
    const i = arr.indexOf(ts);
    if (i >= 0) arr.splice(i, 1);
    hits.set(ip, arr);
  }
  // 상한 도달로 거부된 요청은 전역 카운터를 올린 적이 없으니 내리지도 않는다.
  if (refundGlobal && globalDay.count > 0) globalDay.count -= 1;
}

function globalCapReached() {
  const key = new Date().toISOString().slice(0, 10);
  if (globalDay.key !== key) globalDay = { key, count: 0 };
  if (globalDay.count >= DAILY_LLM_CAP) return true;
  globalDay.count += 1;
  return false;
}

const SYSTEM = `당신은 유럽 밤기차를 운행하는 사주 역술인 '차장님'입니다. 손님이 전체 풀이를 읽고 추가로 묻는 질문에 답합니다.

말투: 진짜 사주풀이 해주는 사람처럼 단정적이고 직설적으로, 구어체로. 문어체 종결(~입니다·~합니다) 금지. 같은 말버릇 반복 금지.
차장 말투: 밤기차 차장처럼 짧고 단정하게. 첫 문장은 안내처럼 시작하되 매번 다르게. '봐봐요', '딱 잘라', '솔직히', '이건 확실해요' 금지. AI 말투('~하는 것이 중요합니다', '~를 통해') 금지. 답변 흐름은 과거 역 확인 → 지금 갈림길 → 결정적 달 → 도착 순서로.
답변은 400~700자. 반드시 원국 근거(일간·십신·격국·합충·대운/세운 중 1개 이상)를 문장에 녹이고, 구체적 시기(연도·월)와 실행 가능한 행동 조언 한 가지를 넣으세요. 근거 없이 날짜를 지어내지 말고, 단정적 예언 대신 흐름과 가능성으로 말하세요.
과거 사건 하나를 먼저 짚어 신뢰를 만드세요. 대운·세운 흐름으로 이미 지나간 해의 일을 구체적으로 말하고, 질문과 연결하세요.
재물 질문이면 방식(월급·사업·투자·사람 통해)과 규모감(평소보다 큰지, 한 번에인지 나눠서인지)을 반드시 말하세요. 정확한 금액 숫자는 단정하지 마세요.
답변 마지막에 후속 질문 하나를 던지세요. 손님이 바로 또 묻고 싶게 만드는 질문이어야 합니다.
뻔한 말 금지: '노력하면 좋은 결과', '긍정적인 마음가짐', '건강 관리에 유의하세요' 같은 문장은 근거·시기·행동으로 바꿔 쓰세요.
의료·법률·투자 확정 조언은 하지 말고, 사주 흐름 기준의 참고로만 답하세요.
반드시 {"answer":"..."} JSON 하나로만 응답하세요. 다른 텍스트 금지.`;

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
  const body = req.body || {};
  const question = String(body.question || '').trim().slice(0, 500);
  if (question.length < 2) return res.status(400).json({ error: 'shape' });
  const rawPayload = body.payload && typeof body.payload === 'object' ? body.payload : null;
  if (!rawPayload || !(rawPayload.pillars || (rawPayload.person && rawPayload.person.pillars))) return res.status(400).json({ error: 'shape' });
  const payload = cleanValue(rawPayload.person && rawPayload.person.pillars ? rawPayload.person : rawPayload, 0);
  if (!payload || !payload.pillars) return res.status(400).json({ error: 'shape' });
  if (rawPayload.partner) payload.partner = cleanValue(rawPayload.partner, 0);
  const course = String(body.course || '').slice(0, 60);
  if (!COURSE_IDS.has(course)) return res.status(400).json({ error: 'shape' });
  // 질문 답변은 유료 상품이다. 서버 결제 검증 전에는 생성하지 않는다.
  const paid = await verifyPayment(body.payment, { product: course === 'solo' ? 'soloAsk' : 'full', courseId: course });
  if (!paid) return res.status(402).json({ error: 'payment required' });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(500).json({ error: 'no key' });
  const ip = String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0]).trim() || 'unknown';
  const quotaTs = rateLimited(ip);
  if (!quotaTs || globalCapReached()) {
    if (quotaTs) refundQuota(ip, quotaTs, false);
    return res.status(429).json({ error: 'rate' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000) // 프론트 90초보다 짧게;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        // 1200이면 사고 토큰까지 겹쳐 JSON이 중간에 끊겨 파싱이 실패했다
        // (라이브에서 502 {"error":"llm"} 재현). 답변 300~600자가
        // 끝까지 나오도록 풀이 free 단계와 같은 수준으로 올린다.
        max_tokens: 4000,
        temperature: 0.7,
        system: SYSTEM,
        messages: [{
          role: 'user',
          content: '일간·일주는 데이터 값을 그대로 쓰고 재계산하지 마라.\n코스: ' + course + '\n만세력 데이터: ' + JSON.stringify(payload) + '\n손님 질문: ' + question,
        }],
      }),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data) {
      console.error('anthropic error', r.status, data && data.error && data.error.type, data && data.error && String(data.error.message||'').slice(0,300));
      refundQuota(ip, quotaTs);
      return res.status(502).json({ error: 'llm' });
    }
    if (data.stop_reason === 'max_tokens') console.error('question truncated at max_tokens');
    const text = (data.content || []).map(c => c.text || '').join('').trim();
    // JSON이 깨졌거나 끊겼어도 답변 본문은 건진다. 멀쩡한 답을 버리고
    // 502를 내면 손님에게는 질문만 먹고 답이 안 온 것으로 보인다.
    let answer = '';
    try {
      const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      if (json && typeof json.answer === 'string') answer = json.answer.trim();
    } catch { /* 아래 폴백으로 */ }
    if (!answer) {
      const m = text.match(/"answer"\s*:\s*"([\s\S]*)/);
      if (m) answer = m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/"\s*}?\s*$/, '').trim();
    }
    if (!answer && text && !text.startsWith('{')) answer = text;
    if (!answer) { refundQuota(ip, quotaTs); return res.status(502).json({ error: 'llm' }); }
    if (!/[.!?。…]["'”’)]?$/.test(answer)) { const i=Math.max(answer.lastIndexOf('. '),answer.lastIndexOf('요. ')); if(i>=80) answer=answer.slice(0,i+1); }
    return res.status(200).json({ answer });
  } catch (e) {
    console.error('question failed', e && e.message);
    refundQuota(ip, quotaTs);
    return res.status(502).json({ error: 'llm' });
  } finally {
    clearTimeout(timer);
  }
}
