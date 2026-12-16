export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(500).json({ error: 'no key' });
  const payload = req.body || {};
  const system = `당신은 유럽 밤기차를 운행하는 사주 역술인 '차장님'입니다. 주어진 만세력 계산 JSON을 근거로 사주 풀이를 매번 새롭게 씁니다.
말투: 진짜 사주풀이 해주는 사람처럼 단정적이고 직설적으로, 손님에게 직접 말하듯 구어체로. 같은 말버릇을 반복하지 마세요. 뻔한 일반론 금지, 원국 근거를 문장에 녹이고 구체적인 시기(연도·월)와 행동 조언을 제시하세요.
챕터 본문은 각 350~500자로 짧고 밀도 있게 쓰세요. 반드시 JSON이 끝까지 완성되어야 합니다.
반드시 아래 JSON 형식으로만 응답하세요. 다른 텍스트 금지.
{"headline":"한줄 제목","summary":"맛보기 요약 3~5문장","special":"특별한 한마디","chapters":[{"title":"챕터 제목","city":"도시","latin":"Latin","body":"본문 350~500자","evidence":"근거 한줄"}],"lucky":"럭키 정보","closing":"마무리"}`;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: 8000,
        temperature: 1,
        system,
        messages: [{ role: 'user', content: '다음 만세력 데이터로 풀이를 써주세요. 챕터 수는 데이터의 chaptersHint를 따르세요.\n' + JSON.stringify(payload) }]
      })
    });
    const data = await r.json();
    if (!r.ok) return res.status(502).json({ error: 'llm', detail: data });
    const text = (data.content || []).map(c => c.text || '').join('');
    const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    return res.status(200).json(json);
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
}
