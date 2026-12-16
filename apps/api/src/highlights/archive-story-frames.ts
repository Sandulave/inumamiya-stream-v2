import {
  about,
  has,
  after,
  draft,
  near,
  type Scene,
  type Turn,
} from './archive-story-scene';
import type { Theme, Act } from './archive-story-language';

// A question is a speech act in a particular post. Do not turn a keyword
// into a question, an answer, a game event, or a quote from the broadcaster.
// Each result names the subject, what was asked, and the indirect question.
type Reading = [subject: Theme, headline: string, indirect: string];
const matches = (post: Turn) => ({
  on: (topic: Theme) => post.k.includes(topic),
  did: (act: Act) => post.a.includes(act),
});
function question(p: Turn): Reading | undefined {
  const { on, did } = matches(p);
  if (!did('ask') || did('puzzled') || did('retort') || did('contrast')) return;
  if (on('tournament') && did('limited'))
    return ['tournament', '大会での回数制限', '大会での回数に制限があるのか'];
  if (on('echo')) return ['echo', '音の聞こえ方', '音の響きが気にならないか'];
  if (on('strategy') && did('strategyExists'))
    return ['strategy', '攻略法はある？', '攻略の方法があるのか'];
  if (on('game') && did('gameTitle'))
    return ['game', 'ゲームのタイトルは？', '何というゲームなのか'];
  if (on('tournament') && did('qualifiers'))
    return ['tournament', '大会の予選はどうなった？', '予選で敗退したのか'];
  if (on('release') && did('sameDay') && did('bought'))
    return ['release', '発売日に買った？', '発売日当日に買ったのか'];
  if (on('release') && did('onRelease'))
    return ['release', '発売日に買う？', '発売日に買うつもりなのか'];
  if (on('release') && did('when') && !on('purchase'))
    return ['release', '発売はいつ？', 'いつ発売されるのか'];
  if (on('purchase')) {
    if (did('bought') && on('pamphlet'))
      return ['pamphlet', 'パンフレットは買った？', 'パンフレットを買ったのか'];
    if (did('sold') && on('shop'))
      return ['shop', '家電量販店で手に入る？', '家電量販店でも買えるのか'];
    if (did('sold') && on('store'))
      return ['store', 'コンビニでも買える？', 'コンビニで手に入るのか'];
    if (did('shouldBuy'))
      return ['purchase', '買っておいた方がいい？', '買っておいた方がいいのか'];
    if (did('bought'))
      return ['purchase', 'もう手に入れた？', 'すでに買ったのか'];
    if (did('willBuy'))
      return ['purchase', '買う予定は？', '買うつもりがあるのか'];
    if (did('sold'))
      return ['purchase', '売ってるところはある？', '売っているのか'];
  }
  if (on('manga') && did('still'))
    return ['manga', '漫画はまだ続いてる？', '漫画が今も続いているのか'];
  if (on('stream') && did('startsAt') && did('endsAt'))
    return [
      'stream',
      '配信は何時から何時まで？',
      '配信がいつ始まり、いつ終わるのか',
    ];
  if (on('stream') && did('startsAt'))
    return [
      'stream',
      on('schedule') ? '次の配信は何時から？' : '配信は何時から？',
      '配信の開始時刻はいつか',
    ];
  if (on('stream') && did('endsAt'))
    return ['stream', '配信はいつまで？', '配信を何時まで続けるのか'];
  if (on('stream') && did('asksDuration'))
    return ['stream', '何時間配信する？', '何時間の配信になるのか'];
  if (on('schedule') && did('when'))
    return ['schedule', '次の配信はいつ？', '次の配信がいつになるのか'];
  if (on('bgm') && did('identify'))
    return ['bgm', '流れているBGMは何の曲？', '流れているBGMは何の曲か'];
  if (on('music') && did('identify'))
    return ['music', 'これ、何の曲？', '何の曲なのか'];
  if (on('reading') && did('made'))
    return [
      'reading',
      '読み上げの仕組み',
      'コメントの読み上げをどう作ったのか',
    ];
  if (on('pottery') && did('possible'))
    return ['pottery', '陶芸もできる？', '陶芸ができるのは本当か'];
  if (on('cooking') && did('selfCater'))
    return ['cooking', 'ふだん自炊する？', '自分で料理をすることはあるのか'];
  if (on('console') && did('tvFree'))
    return [
      'console',
      '本体の画面でも遊べる？',
      'ゲーム機の画面でも遊べるのか',
    ];
  if (on('multiplayer') && did('exclusive'))
    return ['multiplayer', '一人でも遊べる？', '複数人でしか遊べないのか'];
  if (on('stage') && did('knockOut'))
    return ['stage', 'ステージの外に出せる？', 'ステージの外まで飛ばせるのか'];
  if (on('boss') && did('fast'))
    return ['boss', 'ボスまでが早い？', 'ボスまでが早くないか'];
  if (on('sound') && did('lost'))
    return ['sound', '効果音が消えた？', '効果音がなくなったのか'];
  if (on('rules') && did('how'))
    return ['rules', 'どういう仕組み？', 'ゲームの仕組みはどうなっているのか'];
  if (on('position') && did('rightBelow'))
    return ['position', '屋根の下で合ってる？', '場所は屋根の下で合っているか'];
  if (on('challenge') && did('whyNot'))
    return [
      'challenge',
      'やり込みはここまで？',
      'やり込みまで進めなくていいのか',
    ];
  if (on('coaching') && did('exists'))
    return ['coaching', 'コーチングもある？', 'プレイを教わる機会もあるのか'];
  // The object of やった can also be an activity associated with a game.
  if (on('game') && did('played'))
    return ['game', 'ゲームにまつわる質問', 'もうやってみたのか'];
  if (on('game') && did('queryKind'))
    return ['game', 'どんなゲーム？', 'どんな内容のゲームなのか'];
  if (on('air') && did('heatingOn'))
    return ['air', 'もう暖房を入れた？', 'もう暖房を使っているのか'];
  if (on('noise') && did('heardWhat'))
    return ['noise', '今のは何の音？', '何の音だったのか'];
  if (on('stream') && did('watchAgain'))
    return ['stream', 'ふだん見る配信の話', 'どんな配信を見ているのか'];
  if (on('controller') && did('malfunction'))
    return [
      'controller',
      'コントローラーの調子は？',
      'コントローラーが壊れたのか',
    ];
}

function observation(p: Turn): Reading | undefined {
  const { on, did } = matches(p);
  // A suggestion can end in a question mark. It is not a question
  // about something that has already happened.
  if (did('contrast')) return;
  if (on('purchase') && did('suggesting'))
    return [
      'purchase',
      '買ってみたら、という提案',
      'チャットから、買ってみたらどうかという提案が出ます。',
    ];
  if (on('video') && did('shortEdit'))
    return [
      'video',
      'ショート動画にまとめてほしい',
      'チャットから、短い動画にまとめてほしいというリクエストが届きます。',
    ];
  if (did('ask')) return;
  if (
    on('footage') &&
    did('positive') &&
    !did('lost') &&
    !did('difficultyTime') &&
    !did('quiet')
  )
    return [
      'footage',
      on('game') && did('screen') ? 'ゲームの画質にひと言' : '映像への反応',
      did('screen')
        ? '画質の良さに触れるコメントが届きます。'
        : '映像に感心する書き込みがチャットに届きます。',
    ];
  if (on('game') && on('volume') && !on('voice') && did('loud'))
    return [
      'volume',
      'ゲームの音、大きめ？',
      'チャットで、ゲームの音が大きいという指摘が出ます。',
    ];
  if (on('voice') && did('loud') && !on('volume'))
    return [
      'voice',
      '声の大きさにひと言',
      '声が大きいというコメントが届きます。',
    ];
  if (on('volume') && did('quiet') && !on('voice'))
    return [
      'volume',
      '小さく聞こえる音',
      'チャットで音が小さいという指摘が出ます。',
    ];
  if (on('special') && did('recoverWith'))
    return [
      'special',
      '切り返しに使う技',
      'チャットで、スーパーアーツを使った切り返しの話が出ます。',
    ];
  if (on('special') && did('range'))
    return [
      'special',
      '技が届く距離',
      'スーパーアーツの間合いと当て方に触れるコメントが届きます。',
    ];
  if (on('game') && did('praiseWork') && !on('anime') && !on('manga'))
    return [
      'game',
      'ゲームについての感想',
      'チャットでゲームが面白いという感想が出ます。',
    ];
  if (on('ads') && did('more'))
    return [
      'ads',
      'ゲーム広告へのリクエスト',
      'ゲーム広告を見たいという声がチャットに届きます。',
    ];
  if (on('guide') && did('checkSite'))
    return [
      'guide',
      '攻略サイトを見てみる？',
      'チャットから、攻略情報を調べてみてほしいという声が上がります。',
    ];
  if (on('controller') && did('broken'))
    return [
      'controller',
      'コントローラーの調子',
      'チャットでは、コントローラーの故障に触れる人がいます。',
    ];
  if (on('subscription') && did('thanks'))
    return [
      'subscription',
      'サブスクへのお礼',
      'チャットにサブスクへのお礼が書き込まれます。',
    ];
}

// Weight utterances close to the selected moment over late digressions.
// Only a shared theme can link the post to a spoken turn or another author.
function nearbyQuestion({ posts, speech, at, probe }: Scene) {
  // Resolve a corroborating cue by time in either direction. Build each
  // theme index only if a specific question or observation needs it.
  const indexes = new Map<
    Theme,
    { first: Map<number, Turn>; later: Map<number, Turn> }
  >();
  function counterpart(theme: Theme, post: Turn) {
    let index = indexes.get(theme);
    if (!index) {
      const first = new Map<number, Turn>(),
        later = new Map<number, Turn>();
      for (const row of about(posts, theme)) {
        if (!first.has(row.t)) first.set(row.t, row);
        const at = row.p?.find(([tag]) => tag === theme)?.[1];
        if (at != null && !later.has(at)) later.set(at, row);
      }
      index = { first, later };
      indexes.set(theme, index);
    }
    const at = post.p?.find(([tag]) => tag === theme)?.[1];
    const previous = at != null ? index.first.get(at) : undefined;
    if (previous && previous !== post) return previous;
    const next = index.later.get(post.t);
    return next !== post ? next : undefined;
  }
  return posts
    .flatMap((post) => {
      const distance = Math.min(
        Math.abs(post.t - at),
        Math.abs(post.t - probe),
      );
      if (distance > 13) return [];
      const ask = question(post);
      const reading = ask ?? observation(post);
      if (!reading) return [];
      const [theme, title, text] = reading;
      const previous = about(speech, theme)
        .filter((s) => s.end < post.t && near(s, post, 8))
        .at(-1);
      const other = counterpart(theme, post);
      const score =
        (previous ? 16 : 0) + (other ? 8 : 0) + (ask ? 3 : 0) - distance * 0.55;
      return [{ post, theme, title, text, previous, other, ask, score }];
    })
    .sort((a, b) => b.score - a.score)[0];
}

// Prefer a sustained exchange over an unrelated question near the edge.
function continuity(scene: Scene) {
  const { threads, posts, speech } = scene;
  const special = threads.find((t) => t.topic === 'special')?.chat;
  if (special && special.length >= 2 && has(special, 'decision'))
    return draft(
      'chat',
      'スーパーアーツを使う判断',
      'チャットでスーパーアーツが話題になり、使いどころを褒める声が出ます。',
      'スーパーアーツへの反応が同じタイミングに集まっています。',
      special,
      'special',
    );
  const parries = threads.find((t) => t.topic === 'parry')?.chat;
  if (
    parries &&
    parries.length >= 2 &&
    has(parries, 'decided') &&
    has(parries, 'prevents')
  )
    return draft(
      'chat',
      'パリィをされたらどうなる？',
      'パリィに注目するコメントに加えて、技が決まりにくくなるという見方も出ます。',
      '技を受ける側と出す側、両方の話が並びます。',
      parries,
      'parry',
    );
  const echo = threads.find((t) => t.topic === 'echo')?.chat;
  if (echo && echo.length >= 2 && has(echo, 'ask'))
    return draft(
      'chat',
      '音の響き、気になる？',
      '音の重なりや響きが気になるというコメントが続きます。',
      'ほかの人も音の聞こえ方に触れています。',
      echo,
      'echo',
    );
  const elapsed = threads.find((t) => t.topic === 'duration')?.chat;
  const question = elapsed && has(elapsed, 'ask');
  const long =
    elapsed && question && after(elapsed, question, 'difficultyTime', 14);
  if (question && long) {
    const later = after(elapsed, long, 'difficultyTime', 12);
    return draft(
      'chat',
      'その時間、長くない？',
      '時間の長さを確かめるコメントのあと、' +
        (later
          ? '大変そうだという声が続きます。'
          : '大変そうだという声も上がります。'),
      '時間を聞いたときの反応がチャットに重なります。',
      [question, long, later],
      'duration',
    );
  }
  const stream = threads
    .find((t) => t.topic === 'stream')
    ?.chat.filter((x) => x.a.includes('endurance'));
  if (stream && stream.length >= 2)
    return draft(
      'chat',
      '何時間配信する？',
      '長時間の配信を想像するコメントがチャットに並びます。',
      '配信の長さをめぐって、立て続けに反応が届きます。',
      stream,
      'stream',
    );
  const recipe = threads.find((t) => t.topic === 'recipe')?.chat;
  if (
    recipe &&
    recipe.length >= 2 &&
    recipe.some((x) => x.a.includes('recreate')) &&
    recipe.some((x) => x.a.includes('catchphrase'))
  )
    return draft(
      'chat',
      'レシピとお決まりのひと言',
      'チャットでは、レシピを再現するときの決まり文句が話題になります。',
      '別々のコメントが、料理を作るときの言い回しに触れています。',
      recipe,
      'recipe',
    );
  const sample = about(posts, 'barbecue').find(
    (x) => x.a.includes('tryFood') && x.a.includes('ask'),
  );
  if (sample)
    return draft(
      'chat',
      '実際に焼いてみる？',
      '肉を焼いて食べてみないか、という提案がチャットに届きます。',
      placement(scene, sample, false),
      [sample],
      'barbecue',
    );
  const remark = has(speech, 'authoring');
  const repeat = remark && after(speech, remark, 'authoring', 9);
  const rank = repeat && after(speech, repeat, 'rankName', 12);
  const congratulations = rank && after(posts, rank, 'congrats', 12);
  if (remark && repeat && rank)
    return draft(
      congratulations ? 'exchange' : 'speech',
      'ランクの話、どう書けばいい？',
      '何と投稿しようかと繰り返し考えたあと、ランクの話に移ります。' +
        (congratulations ? 'チャットからはお祝いの言葉も。' : ''),
      congratulations
        ? '言葉を選んでいるところから、お祝いの反応まで追えます。'
        : '何度か言い直しながら、投稿の言葉を選ぶところです。',
      [remark, repeat, rank, congratulations],
      'rank',
    );
  const missed = about(speech, 'game').find((x) => x.a.includes('noHit'));
  const surprised = missed && after(speech, missed, 'ask', 10);
  const response = missed && after(posts, missed, 'laugh', 12);
  if (missed && surprised && response)
    return draft(
      'exchange',
      '外しすぎ、とひと言',
      'ゲームで何度も外しているとこぼす声が聞こえ、チャットにも笑いが出ます。',
      'ぼやきのあと、次の声とチャットの反応まで追えます。',
      [missed, surprised, response],
      'game',
    );
}

export function linkedPosts(scene: Scene) {
  const related = continuity(scene);
  if (related) return related;
  const { posts } = scene;
  const issue = nearbyQuestion(scene);
  if (!issue) return;
  const { post, theme, title, text, previous, other, ask } = issue;
  const stronger = scene.threads[0];
  if (
    !other &&
    !previous &&
    stronger &&
    stronger.topic !== theme &&
    stronger.score > 6 &&
    !stronger.chat.includes(post)
  )
    return;
  const description = !ask
    ? text
    : previous
      ? '同じ話題で、チャットから' + text + 'と質問が届きます。'
      : other && other.t < post.t
        ? (theme === 'game' ? 'ゲームの話が続く中、' : '同じ話題が続く中、') +
          text +
          'と尋ねるコメントが出ます。'
        : theme === 'bgm' ||
            theme === 'music' ||
            theme === 'air' ||
            theme === 'shop' ||
            theme === 'game' ||
            theme === 'reading' ||
            theme === 'console'
          ? text + '、チャットから質問が届きます。'
          : theme === 'release' ||
              theme === 'stage' ||
              theme === 'sound' ||
              theme === 'cooking' ||
              theme === 'challenge'
            ? 'チャットで' + text + 'と尋ねる人がいます。'
            : 'チャットから、' + text + 'と質問が届きます。';
  const reason = previous
    ? '話題に上った直後に、チャットも同じ点に触れています。'
    : other
      ? '短い間に、別の人も同じ話題に触れています。'
      : placement(scene, post, !!ask);
  if (theme === 'purchase' && post.a.includes('shouldBuy')) {
    const sold = about(posts, theme).find(
      (x) =>
        x.t > post.t &&
        near(x, post, 9) &&
        x.a.includes('ask') &&
        x.a.includes('sold'),
    );
    if (sold)
      return draft(
        'chat',
        '買っておく？ そもそも売ってる？',
        '買っておいた方がいいか、という質問のあとに、売っているのかを尋ねるコメントが続きます。',
        '買うかどうかから、手に入るかどうかへと話が移ります。',
        [post, sold],
        theme,
      );
  }
  return draft(
    previous ? 'exchange' : 'chat',
    title,
    description,
    reason,
    [post, previous, other],
    theme,
  );
}

// Keep the viewer-facing reason tied to the actual trigger. No inference
// about who spoke, what the streamer answered, or whether a claim is true.
export function placement(scene: Scene, post: Turn, ask: boolean) {
  const { raw, start, stop } = scene;
  const audio = raw.audioPeakTimestampSeconds;
  const subject = ask ? '質問' : 'コメント';
  if (
    audio != null &&
    audio >= start &&
    audio < stop &&
    raw.reasons?.includes('speechLike')
  ) {
    const gap = post.t - audio;
    if (gap >= 3 && gap <= 12)
      return '声が強くなって少ししてから、' + subject + 'が届きます。';
    if (gap <= -3 && gap >= -12)
      return subject + 'が出たあと、声の調子が変わります。';
    if (Math.abs(gap) < 3)
      return '声が強くなるところに、' + subject + 'が重なります。';
  }
  const chat = raw.chatPeakTimestampSeconds;
  if (
    chat != null &&
    chat >= start &&
    chat < stop &&
    Math.abs(chat - post.t) <= 5 &&
    (raw.chatMessageCount10s ?? 0) > 1
  )
    return subject + 'の前後に、ほかの書き込みも集まっています。';
  return post.t > start + 3
    ? 'この' + subject + 'が出る少し前から聞けます。'
    : 'この' + subject + 'が出たあとの様子を見られます。';
}
