import {
  about,
  after,
  draft,
  has,
  near,
  type Draft,
  type Scene,
} from './archive-story-scene';
import { linkedPosts } from './archive-story-frames';
import { lexicon, type Act } from './archive-story-language';

// A named exchange needs a specific sequence. Matching a bare topic or a
// reaction peak alone must never complete a statement about what happened.
function gestures({ speech, posts }: Scene) {
  const opening = has(speech, 'opening');
  const call = opening && after(speech, opening, 'call', 5);
  if (!opening || !call) return;
  const hands = posts.filter((x) => x.t >= opening.t && x.t <= call.end + 8);
  const paper = has(hands, 'paper'),
    scissors = has(hands, 'scissors'),
    rock = has(hands, 'rock');
  const retort = after(posts, call, 'handCorrection', 10);
  const moves = (
    [
      ['グー', rock],
      ['チョキ', scissors],
      ['パー', paper],
    ] as const
  )
    .filter(([, row]) => !!row)
    .sort((a, b) => a[1]!.t - b[1]!.t);
  if (moves.length >= 2 && moves[0][1] !== moves[1][1]) {
    const names = moves
      .slice(0, 2)
      .map(([name]) => name)
      .join('や');
    return draft(
      'exchange',
      retort ? 'じゃんけん、最初の手は？' : 'チャットも一緒にじゃんけん',
      '「最初はグー」の声に合わせて、チャットに' +
        names +
        'が並びます。' +
        (retort ? '最初の手にはツッコミも。' : ''),
      '掛け声のあと、チャットに違う手が次々と出てくるところです。',
      [opening, call, moves[0][1], moves[1][1], retort],
      'janken',
    );
  }
  return draft(
    'speech',
    'じゃんけんの掛け声',
    '「最初はグー」から、じゃんけんの掛け声が続きます。',
    '最初の掛け声から続けて聞けます。',
    [opening, call],
    'janken',
  );
}

function thanks({ speech, posts }: Scene) {
  const first = has(speech, 'thanks');
  const again = first && after(speech, first, 'thanks', 6);
  const mention = about(speech, 'subscription').find(
    (x) => first && x.t >= first.t && near(first, x, 9),
  );
  const post = about(posts, 'subscription').find(
    (x) => near(mention, x, 9) && first && x.t >= first.t,
  );
  if (!mention || !post || !first) return;
  const reaction = after(posts, first, 'surprise', 9);
  const reply = after(posts, first, 'thanks', 15);
  const qualified =
    reply &&
    reply.t >= mention.end &&
    reply.a.includes('notReceived') &&
    reply.a.includes('contrast');
  return draft(
    'exchange',
    qualified
      ? 'サブスクの話と、お礼の続き'
      : reply
        ? 'サブスクとお礼のやり取り'
        : 'サブスクとお礼の声',
    qualified
      ? 'サブスクの話が出ると、チャットでお礼を言いつつ、受け取っていないと付け加える人も。'
      : (again && again.t <= mention.t
          ? 'お礼を繰り返したあと、'
          : 'お礼の言葉とともに、') +
          'サブスクの話が出ます。' +
          (reply
            ? 'チャットからもお礼のひと言が。'
            : reaction
              ? 'チャットには驚きの声も。'
              : 'チャットでも同じ話題に触れています。'),
    qualified
      ? 'お礼のあとに、ひと言添えるところです。'
      : reaction
        ? 'お礼の声に続いて、驚いた様子のコメントが届きます。'
        : 'サブスクの話に、チャットでも反応があります。',
    [first, again, mention, post, reply, reaction],
    'subscription',
  );
}

function clarification({ speech, posts }: Scene) {
  const first = speech.find(
    (x) =>
      x.a.includes('first') &&
      !x.a.includes('correction') &&
      !x.a.includes('ask'),
  );
  const second = first && after(speech, first, 'correction', 5);
  if (
    first &&
    second &&
    second.a.includes('first') &&
    !second.a.includes('ask')
  ) {
    const congrats = posts.find(
      (p) => p.a.includes('congrats') && near(p, first, 14),
    );
    return draft(
      congrats ? 'exchange' : 'speech',
      '一発クリア、と言いかけて',
      '一発クリアという言葉が出ますが、すぐに言い直しています。' +
        (congrats ? 'チャットにはお祝いの言葉も。' : ''),
      congrats
        ? congrats.t >= second.end
          ? '言い直したあとに、お祝いのコメントが届くところです。'
          : congrats.t < second.t
            ? 'お祝いのコメントと、そのあとの言い直しを続けて追えます。'
            : '言い直しとお祝いのコメントが、ほぼ同時に重なります。'
        : '最初のひと言と、そのあとの訂正まで聞けます。',
      [first, second, congrats],
      'clear',
    );
  }
  const corrected = has(speech, 'correction');
  const again = corrected && after(speech, corrected, 'correction', 6);
  const what = again && after(posts, again, 'what', 14);
  if (corrected && again && what)
    return draft(
      'exchange',
      '何が起きたのか、チャットにも疑問',
      '間違えたという声が続き、チャットからも何が起きたのかと尋ねるコメントが届きます。',
      '声が変わるところから、チャットの戸惑いまで追えます。',
      [corrected, again, what],
    );
}

function passage({ speech, posts, threads }: Scene) {
  const media = about(speech, 'anime')[0];
  const manga = about(posts, 'manga').find(
    (p) =>
      media &&
      p.t > media.t &&
      p.a.includes('still') &&
      p.a.includes('ask') &&
      near(media, p, 7),
  );
  if (media && manga)
    return draft(
      'exchange',
      'アニメの話から、漫画の続きへ',
      'アニメの話が出たところで、チャットからは漫画が今も続いているのかと質問が届きます。',
      'アニメから漫画へと、話題が移るところです。',
      [media, manga],
      'manga',
    );
  const reaction = about(posts, 'anime').find(
    (p) => p.a.includes('review') && !p.a.includes('ask'),
  );
  if (reaction) {
    const both = reaction.k.includes('manga');
    const good = reaction.a.includes('praiseWork');
    const other = after(posts, reaction, 'praiseWork', 6);
    return draft(
      'chat',
      both ? '漫画とアニメの感想' : 'アニメを見た感想',
      'チャットに' +
        (both ? '漫画とアニメ' : 'アニメ') +
        (good
          ? 'が面白かったという声が届きます。'
          : 'についての感想が書き込まれます。'),
      other
        ? '続けて、面白かったという声が届きます。'
        : '作品の感想が出た前後の話を聞けます。',
      [reaction, other],
      'anime',
    );
  }
  const time = threads.find((t) => t.topic === 'duration');
  if (
    time &&
    time.speech.length >= 2 &&
    has(time.speech, 'remaining') &&
    time.speech.some((s) => s.k.includes('game'))
  ) {
    const ask = posts.find(
      (p) =>
        p.a.includes('howLong') &&
        p.a.includes('ask') &&
        p.k.includes('stream') &&
        p.t >= time.speech[0].end &&
        near(p, time.speech[1]),
    );
    if (ask && (ask.a.includes('aboutTime') || ask.a.includes('endurance')))
      return draft(
        'exchange',
        '待ち時間の話から、配信の長さへ',
        'ゲームの待ち時間の話が出ると、チャットからは' +
          (ask.a.includes('aboutTime')
            ? 'その間ずっと配信するのか'
            : '長時間の配信になるのか') +
          'と質問が届きます。',
        '待ち時間から配信時間へと、質問で話の向きが変わります。',
        [time.speech[0], time.speech[1], ask],
        'duration',
      );
  }
  const tip = has(speech, 'viewAdvice');
  const next = tip && after(speech, tip, 'another', 6);
  if (
    tip &&
    tip.k.includes('chat') &&
    next &&
    about(speech, 'chat').length >= 2
  ) {
    return draft(
      'speech',
      'ほかの人も見てみたら？',
      'ほかの人の様子も見てみたら、という提案がチャットに来たときの話です。',
      'どんなことを勧められたのか、そのときの言葉をたどれます。',
      [tip, next, ...about(speech, 'chat')],
      'chat',
    );
  }
  const dessert = about(posts, 'grilling').find((p) => p.k.includes('frozen'));
  if (
    dessert &&
    (about(posts, 'eating').some(
      (x) => x.t > dessert.t && near(x, dessert, 16),
    ) ||
      speech.some((s) => s.t > dessert.t && near(dessert, s, 15)))
  ) {
    return draft(
      'chat',
      '冷凍の回転焼きの話',
      dessert.a.includes('taste')
        ? '冷凍の回転焼きを食べたことがある、というコメントが届きます。'
        : 'チャットで、冷凍の回転焼きの話が出ます。',
      '食べものの話題が出た前後を聞けます。',
      [dessert],
      'grilling',
    );
  }
  const meal = about(speech, 'ramen')[0];
  const frozen = about(speech, 'frozen').find(
    (s) => s.t >= (meal?.end ?? Infinity) && near(s, meal),
  );
  if (meal && frozen)
    return draft(
      'speech',
      'ラーメンから冷凍食品の話へ',
      'ラーメンの話がひと段落して、今度は冷凍食品の話に移ります。',
      '食べものの話が次の話題につながるところです。',
      [meal, frozen],
      'ramen',
    );
  const overtime = threads.find((t) => t.topic === 'overtime');
  if (
    overtime?.speech.length &&
    overtime.chat.filter((p) => p.t >= overtime.speech[0].end).length >= 2
  ) {
    const day = has(overtime.speech, 'nextDay');
    return draft(
      'exchange',
      day ? '明日の残業をめぐって' : '残業の話がチャットにも',
      (day ? '明日の残業' : '残業') +
        'に話が及び、チャットでも同じ話題のコメントが続きます。',
      '仕事の話を、チャットの反応と一緒に追えます。',
      [...overtime.speech, ...overtime.chat],
      'overtime',
    );
  }
}

function situation({ speech, posts }: Scene) {
  const explanation = has(speech, 'loop');
  const combo =
    explanation &&
    about(speech, 'combo').find(
      (s) =>
        s.t >= explanation.end &&
        near(s, explanation, 2) &&
        s.a.includes('possible'),
    );
  if (explanation?.a.includes('explain') && combo)
    return draft(
      'speech',
      'どこまでコンボがつながる？',
      '何度でもコンボがつながるようなものだと話しています。',
      'コンボがどれほど続くのか、短く説明するところです。',
      [explanation, combo],
      'combo',
    );
  const earlier = has(speech, 'usedToLaugh');
  const current = earlier && after(speech, earlier, 'noLaugh', 11);
  const expression = has(speech, 'expression');
  if (earlier && current && expression && near(expression, current, 6))
    return draft(
      'speech',
      '笑っていたときと、そのあとの表情',
      '笑っていたときの話に続いて、もう笑っていないと表情の違いに触れます。',
      'ふたつの表情を比べるくだりを続けて聞けます。',
      [earlier, expression, current],
    );
  const stop = speech.findIndex((s) => s.nuance === 'stopPlaying');
  if (stop > 0) {
    const before = speech[stop - 1],
      pause = speech[stop],
      review = speech[stop + 1];
    if (
      before.k.length === 1 &&
      before.k[0] === 'game' &&
      !before.a.includes('ask') &&
      review?.nuance === 'enjoying' &&
      before.end <= pause.t &&
      pause.end <= review.t &&
      near(before, pause, 2) &&
      near(pause, review, 2) &&
      !posts.some(
        (p) =>
          p.t >= before.t && p.t < review.t && p.k.some((k) => k !== 'game'),
      )
    )
      return draft(
        'speech',
        'ゲームのやめどき',
        'ゲームをやめる話をしたそばから、そのゲームの面白さを語ります。',
        'やめるかどうか、少し前から話の流れを追えます。',
        [before, pause, review],
        'game',
      );
  }
  const worry = has(speech, 'wait');
  const ask = has(speech, 'what');
  const surprised = posts.find(
    (p) => p.a.includes('surprise') && near(p, worry),
  );
  if (worry && ask && surprised && near(ask, worry, 6) && ask.t < worry.t)
    return draft(
      'exchange',
      '何これ、ちょっと待って',
      '何が起きたのかを尋ねる声に、待ってほしいという言葉が続きます。チャットにも驚きが見えます。',
      '短いひと言のあいだに、反応が変わっていきます。',
      [ask, worry, surprised],
    );
  const recover = about(speech, 'recovery')[0];
  const miss = about(speech, 'miss').find(
    (x) => near(x, recover, 5) && x.t > recover.t,
  );
  if (recover && miss && miss.k.includes('game'))
    return draft(
      'speech',
      '回復の話から、攻撃の当たり方へ',
      '回復に触れたあと、ゲームで何度も外してしまうことに話が移ります。',
      '次にどうするかという話と、そのあとのぼやきを続けて聞けます。',
      [recover, miss],
      'recovery',
    );
  const again = has(speech, 'repeat');
  const thanks = again && after(speech, again, 'thanks', 7);
  if (again && thanks)
    return draft(
      'speech',
      'もう一回、のあとにお礼',
      'もう一度やってみる話が出たあとに、感謝の言葉が続きます。',
      '次をどうするか話すところから聞けます。',
      [again, thanks],
    );
  const start = has(speech, 'start');
  const end = start && after(speech, start, 'end', 12);
  if (start && end && end.t >= start.end) {
    const echo = posts.find(
      (p) => p.a.includes('end') && p.t >= end.end && near(p, end),
    );
    const surprise = after(speech, end, 'surprise', 4);
    // An extra beat needs a second cue, followed by independent chat.
    // Only describe the words. Neither the event nor its outcome is known.
    const beat =
      surprise && echo && surprise.t >= end.end && surprise.t < echo.t
        ? surprise
        : undefined;
    if (echo && (near(start, end, 8) || beat)) {
      const ambiguous = [...speech, ...posts].some(
        (s) =>
          s.t >= start.t &&
          s.t <= echo.t &&
          (s.k.length || s.a.includes('ask') || s.a.includes('correction')),
      );
      if (!ambiguous)
        return draft(
          'exchange',
          '始まったと思ったら、もう終わり？',
          '始まりを知らせる声のあと、ほどなくして終わったというひと言が。チャットにも同じ反応が続きます。',
          beat
            ? '終わりを告げた直後の、驚いた声まで聞けます。'
            : '始まりと終わりを告げる声の間が短いところです。',
          [start, end, beat, echo],
        );
    }
  }
  const retry = has(speech, 'ask');
  const echo = retry && after(posts, retry, 'what', 9);
  if (retry && retry.a.includes('what') && echo)
    return draft(
      'exchange',
      '何が起きたのか、声にもチャットにも',
      '状況を尋ねる声のあとに、チャットでも似た疑問が上がります。',
      '声と文字で、戸惑いが重なるところです。',
      [retry, echo],
    );
}

const reactions: [Act, string][] = [
  ['laugh', '笑い'],
  ['surprise', '驚き'],
  ['retort', 'ツッコミ'],
  ['praise', '称賛'],
  ['ask', '質問'],
  ['agree', '同意'],
  ['cheer', '応援'],
  ['congrats', 'お祝い'],
];
function topicScene({ threads, posts }: Scene) {
  const top = threads[0];
  if (!top) return;
  const { topic, speech, chat } = top;
  const word = lexicon[topic][0];
  const multiPost = chat.some((c) => c.p?.some(([tag]) => tag === topic));
  const s = speech[0],
    c = chat[0];
  const mixed = !!s && !!c && chat.some((x) => x.t >= s.end);
  const support = mixed
    ? [...speech, ...chat]
    : speech.length >= 2
      ? speech
      : chat;
  const kind = mixed ? 'exchange' : speech.length >= 2 ? 'speech' : 'chat';
  if (kind === 'chat' && !multiPost) return;
  if (kind === 'chat') {
    const inviting = has(chat, 'invitation');
    if (topic === 'movie' && inviting)
      return draft(
        'chat',
        '映画、見に行こうか',
        '映画の話題で、見に行こうという提案がチャットに出ます。',
        '映画の話題に触れるコメントが重なっています。',
        support,
        topic,
      );
    const ownership = has(chat, 'owned');
    if (topic === 'console' && ownership) {
      // "Do you own one?" and a later question on a different aspect of
      // the console are not interchangeable. No inference about the model,
      // who owns it or the answer, even when both posts mention ownership.
      const question = chat.find(
        (p) => p.a.includes('ask') && p.t > ownership.t,
      );
      if (question && !ownership.a.includes('ask') && near(ownership, question))
        return draft(
          kind,
          'ゲーム機の話に続く質問',
          'ゲーム機を持っているかどうかに触れたあと、チャットにゲーム機についての質問が届きます。',
          '話題が出てから、次の質問までを続けて追えます。',
          [ownership, question],
          topic,
        );
      return draft(
        kind,
        ownership.a.includes('ask')
          ? 'ゲーム機、持ってる？'
          : 'ゲーム機をめぐる会話',
        'ゲーム機を持っているかどうかが、チャットの話題になります。',
        '同じ話題に、ほかの人も触れています。',
        support,
        topic,
      );
    }
    if (topic === 'stream' && chat.some((p) => p.k.includes('notice')))
      return draft(
        kind,
        '配信タイトルが話題に',
        '配信についての書き込みが続き、タイトルに触れる人もいます。',
        'タイトルに触れた書き込みを、その前後と一緒に読めます。',
        support,
        topic,
      );
    const media = chat.find(
      (p) => p.k.includes('anime') && p.k.includes('manga'),
    );
    if (topic === 'game' && media)
      return draft(
        kind,
        'ゲームに漫画、アニメも',
        'ゲームの話題に、漫画とアニメも一緒に挙げるコメントが届きます。',
        'ひとつの書き込みに、いくつかのジャンルが並ぶところです。',
        support,
        topic,
      );
    const broken = has(chat, 'broken');
    const fear = has(chat, 'fear');
    if (topic === 'chair' && broken?.a.includes('ask'))
      return draft(
        kind,
        '椅子が壊れた？',
        'チャットで椅子の話が続き、壊れたのかと尋ねる声も上がります。',
        '椅子を気にするコメントが重なったところです。',
        support,
        topic,
      );
    if (topic === 'transit' && fear)
      return draft(
        kind,
        '電車の話に、怖いとの声',
        'チャットで電車の話が続く中、怖いという反応が出ます。',
        '電車の話に、続けて反応が集まっています。',
        support,
        topic,
      );
    if (topic === 'work' && chat.some((x) => x.k.includes('leave')))
      return draft(
        kind,
        '仕事は休み？ チャットのやり取り',
        '仕事の話が出る中で、チャットには休みについての書き込みもあります。',
        '仕事と休み、両方に触れたコメントが並びます。',
        support,
        topic,
      );
  }
  if (
    kind === 'chat' &&
    topic === 'store' &&
    chat.some((p) => p.k.includes('newItem'))
  )
    return draft(
      kind,
      'コンビニの新商品',
      'チャットでコンビニが話題になり、新商品にも話が及びます。',
      '同じ店に触れた投稿が続いています。',
      support,
      topic,
    );
  if (
    kind === 'chat' &&
    topic === 'advantage' &&
    chat.some((p) => p.k.includes('revenge'))
  )
    return draft(
      kind,
      'どちらが有利？',
      'チャットでは有利不利の話が続き、反撃に触れる人もいます。',
      '対戦の有利不利に、別々の人が触れています。',
      support,
      topic,
    );
  const ask = has(support, 'ask');
  const reaction = reactions.find(([act]) =>
    chat.some((x) => x.a.includes(act) && (!s || x.t >= s.end)),
  );
  const next = ask && after(posts, ask, 'agree', 8);
  if (ask && next && next.k.includes(topic))
    return draft(
      kind,
      word + 'についての問いかけ',
      word + 'をめぐる疑問に続いて、チャットにも同意するコメントが届きます。',
      '問いかけのあと、同じ話題で反応が返ってくるところです。',
      [...support, next],
      topic,
    );
  if (kind === 'chat') {
    if (
      ask &&
      chat.some((p) => p.t > ask.t && p.a.includes('ask') && near(ask, p))
    )
      return draft(
        kind,
        word + 'について、続けて質問',
        'チャットで' +
          word +
          'についての質問が出ると、続けて同じ話題で別の問いかけが届きます。',
        '同じ話題について、何が気になったのかを読み比べられます。',
        support,
        topic,
      );
    const review = has(chat, 'review');
    if (review && !ask && !reaction && topic !== 'chat')
      return draft(
        kind,
        word + 'をめぐる感想',
        'チャットで' + word + 'が話題になり、感想を寄せる人もいます。',
        '同じ話題に触れた書き込みをまとめて読めます。',
        support,
        topic,
      );
    if (topic === 'chat' && !ask && !reaction)
      return draft(
        kind,
        '書き込みも話題に',
        'コメントそのものについて、別々の人が触れています。',
        '前後の書き込みも一緒に追えるところです。',
        support,
        topic,
      );
    const talk = topic === 'chat' ? '書き込み' : word;
    const title = ask ? talk + 'についての質問' : word + 'をめぐるチャット';
    return draft(
      kind,
      title,
      ask
        ? talk + 'についての問いかけがあり、ほかの人もこの話題に触れています。'
        : reaction
          ? word +
            'がチャットの話題に。' +
            reaction[1] +
            'の声も上がっています。'
          : 'チャットでは、' + word + 'の話題が続いています。',
      '短い間に同じ話題が重なっています。',
      support,
      topic,
    );
  }
  if (kind === 'exchange' && topic === 'game' && !ask) {
    const doubt = speech.find((x) => x.nuance === 'objection');
    const later =
      doubt && chat.find((x) => x.t >= doubt.end && near(x, doubt, 20));
    if (doubt && later)
      return draft(
        kind,
        'ゲームの話で、ひとつ疑問',
        'ゲームの話の途中で、おかしくないかと疑問の声が。そのあとチャットにもゲームの話が出ます。',
        'ひとつの話題を、声とチャットの両方で追えます。',
        [doubt, later],
        topic,
      );
  }
  if (kind === 'exchange')
    return draft(
      kind,
      word + (ask ? 'をめぐる疑問' : 'の話がチャットにも'),
      ask?.source === 'chat'
        ? word + 'の話が出ると、チャットでもこの話題について質問が出ます。'
        : reaction
          ? word +
            'が話題に上り、チャットには' +
            reaction[1] +
            'のコメントが届きます。'
          : word + 'の話が出たあと、コメントにも同じ話題が登場します。',
      '話し声と、そのあとのチャットを一緒に追える区間です。',
      support,
      topic,
    );
  return draft(
    kind,
    word +
      (ask
        ? 'についての疑問'
        : topic === 'game' && has(speech, 'review')
          ? 'の感想'
          : 'の話'),
    ask
      ? word + 'について話す途中で、疑問を口にするところがあります。'
      : topic === 'game' && has(speech, 'review')
        ? 'ゲームについて話す中で、どんな印象を持ったかにも触れています。'
        : topic === 'game' && has(speech, 'past')
          ? 'ゲームの話の中で、以前のことにも触れています。'
          : undefined,
    'ひとつの話題が続くところを、前後の発言ごと聞けます。',
    support,
    topic,
  );
}

export function discourse(scene: Scene): Draft | undefined {
  return (
    gestures(scene) ??
    thanks(scene) ??
    clarification(scene) ??
    passage(scene) ??
    situation(scene) ??
    linkedPosts(scene) ??
    topicScene(scene)
  );
}
