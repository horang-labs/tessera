import type { Language } from '@/lib/settings/types';
import type { MasterJobPhase, MasterNotice } from './types';

export interface TelegramTexts {
  paired: (name: string) => string;
  help: string;
  unsupported: string;
  fileFailed: string;
  newConversation: string;
  stopped: string;
  nothingRunning: string;
  noWork: string;
  permission: string;
  permissionCut: string;
  allow: string;
  deny: string;
  allowed: string;
  denied: string;
  closed: string;
  recommend: (label: string) => string;
  /** Heads the number of open jobs. */
  active: string;
  offline: string;
  pullRequest: Record<'running' | 'passed' | 'failed' | 'conflict' | 'merged' | 'closed', string>;
  phases: Record<MasterJobPhase, string>;
  notices: Partial<Record<MasterNotice, string>>;
  commands: { status: string; stop: string; new: string; help: string };
}

const en: TelegramTexts = {
  paired: (name) => `Connected, ${name}. Tell me what you need, and I will have it done in Tessera.`,
  help: 'Just write what you need. I start the work in Tessera, keep an eye on it and tell you the result. The pinned message always shows how things stand.\n\nWhen I ask something, press a button or reply in your own words. Reply to any message to talk about that job.\n\n/status work in progress\n/stop stop my current answer\n/new start a new conversation (work keeps running)',
  unsupported: 'I can read text, photos and files. Please send it as one of those.',
  fileFailed: 'I could not download that file. Telegram bots can receive files up to 20 MB.',
  newConversation: 'New conversation. Work in progress keeps running.',
  stopped: 'Stopped.',
  nothingRunning: 'I am not answering anything right now.',
  noWork: 'No work in progress.',
  permission: 'The session asks for permission:',
  permissionCut: 'The request is too long to show here. Open the session in Tessera to allow it.',
  allow: 'Allow',
  deny: 'Deny',
  allowed: 'Allowed',
  denied: 'Denied',
  closed: 'Already handled',
  recommend: (label) => `I would go with “${label}”.`,
  active: 'In progress',
  offline: '⏸ Tessera is off',
  pullRequest: { running: 'checks running', passed: 'checks passed', failed: 'checks failed', conflict: 'has conflicts', merged: 'merged', closed: 'closed' },
  phases: { needs_user: 'Needs you', working: 'Working', checking: 'Checking the result', watching: 'Watching the PR', idle: 'Not moving', done: 'Done', dropped: 'Dropped' },
  notices: {
    login: 'Claude Code is not signed in. Sign in with claude in a terminal, then write to me again.',
    limit: 'The Claude usage limit is reached. Work already running is not affected; write to me again later.',
    busy: 'Claude is not responding right now. Please write again in a moment.',
    not_found: 'I could not start Claude Code. Check that it is installed on the computer running Tessera.',
    failed: 'Something went wrong while answering.',
    paused: 'I have gone on for a long time without hearing from you, so I paused. Write anything to let me continue.',
  },
  commands: { status: 'Work in progress', stop: 'Stop the current answer', new: 'New conversation', help: 'How to use' },
};

const ko: TelegramTexts = {
  paired: (name) => `${name} 님, 연결됐어요. 필요한 일을 말씀하시면 테세라에서 진행할게요.`,
  help: '하고 싶은 일을 그냥 적어 주세요. 테세라에서 작업을 시작하고, 지켜보다가 결과를 알려 드려요. 맨 위에 고정된 메시지에서 늘 현황을 볼 수 있어요.\n\n제가 여쭤보면 버튼을 누르거나 직접 답장해 주세요. 어떤 메시지든 답장하면 그 일에 대한 말씀으로 알아들어요.\n\n/status 진행 중인 일\n/stop 지금 답변 멈추기\n/new 새 대화 시작(작업은 계속 진행)',
  unsupported: '글, 사진, 파일만 읽을 수 있어요. 그중 하나로 보내 주세요.',
  fileFailed: '파일을 받지 못했어요. 텔레그램 봇은 20MB까지만 받을 수 있어요.',
  newConversation: '새 대화를 시작했어요. 진행 중인 작업은 계속돼요.',
  stopped: '멈췄어요.',
  nothingRunning: '지금 답변 중인 내용이 없어요.',
  noWork: '진행 중인 일이 없어요.',
  permission: '세션이 권한을 요청했어요.',
  permissionCut: '요청 내용이 길어 여기에 다 보여 드릴 수 없어요. 허용하려면 테세라에서 세션을 열어 주세요.',
  allow: '허용',
  deny: '거부',
  allowed: '허용함',
  denied: '거부함',
  closed: '이미 처리됐어요',
  recommend: (label) => `저라면 ‘${label}’ 쪽이에요.`,
  active: '진행 중',
  offline: '⏸ 테세라가 꺼져 있어요',
  pullRequest: { running: 'CI 도는 중', passed: 'CI 통과', failed: 'CI 실패', conflict: '충돌 있음', merged: '머지됨', closed: '닫힘' },
  phases: { needs_user: '정해 주세요', working: '작업 중', checking: '결과 확인 중', watching: 'PR 지켜보는 중', idle: '멈춰 있음', done: '완료', dropped: '그만둠' },
  notices: {
    login: 'Claude Code에 로그인되어 있지 않아요. 터미널에서 claude로 로그인한 뒤 다시 말씀해 주세요.',
    limit: 'Claude 사용 한도에 도달했어요. 이미 진행 중인 작업에는 영향이 없어요. 나중에 다시 말씀해 주세요.',
    busy: 'Claude가 지금 응답하지 않아요. 잠시 후 다시 보내 주세요.',
    not_found: 'Claude Code를 실행하지 못했어요. 테세라가 켜진 컴퓨터에 설치돼 있는지 확인해 주세요.',
    failed: '답변하는 중에 문제가 생겼어요.',
    paused: '말씀 없이 오래 진행해서 잠시 멈췄어요. 아무 말이나 보내 주시면 이어서 할게요.',
  },
  commands: { status: '진행 중인 일', stop: '지금 답변 멈추기', new: '새 대화', help: '사용 방법' },
};

const ja: TelegramTexts = {
  paired: (name) => `${name}さん、接続しました。やりたいことを送ってください。Tesseraで進めます。`,
  help: 'やりたいことをそのまま書いてください。Tesseraで作業を始め、見守って、結果をお知らせします。固定されたメッセージでいつでも状況を確認できます。\n\n質問にはボタンを押すか、自分の言葉で返信してください。どのメッセージも、返信するとその作業についての話として受け取ります。\n\n/status 進行中の作業\n/stop 今の回答を止める\n/new 新しい会話（作業は続きます）',
  unsupported: 'テキスト、写真、ファイルを読めます。いずれかで送ってください。',
  fileFailed: 'ファイルを受け取れませんでした。Telegramのボットが受け取れるのは20MBまでです。',
  newConversation: '新しい会話を始めました。進行中の作業は続きます。',
  stopped: '止めました。',
  nothingRunning: '今は回答していません。',
  noWork: '進行中の作業はありません。',
  permission: 'セッションが許可を求めています。',
  permissionCut: '内容が長いためここでは全部表示できません。許可するにはTesseraでセッションを開いてください。',
  allow: '許可',
  deny: '拒否',
  allowed: '許可しました',
  denied: '拒否しました',
  closed: '対応済みです',
  recommend: (label) => `「${label}」をおすすめします。`,
  active: '進行中',
  offline: '⏸ Tesseraが停止しています',
  pullRequest: { running: 'CI実行中', passed: 'CI成功', failed: 'CI失敗', conflict: 'コンフリクトあり', merged: 'マージ済み', closed: 'クローズ済み' },
  phases: { needs_user: '判断が必要', working: '作業中', checking: '結果を確認中', watching: 'PRを見守り中', idle: '止まっています', done: '完了', dropped: '中止' },
  notices: {
    login: 'Claude Codeにログインしていません。ターミナルのclaudeでログインしてから、もう一度送ってください。',
    limit: 'Claudeの利用上限に達しました。進行中の作業には影響しません。後でもう一度送ってください。',
    busy: 'Claudeが応答していません。少し待ってからもう一度送ってください。',
    not_found: 'Claude Codeを起動できませんでした。Tesseraを動かしているコンピューターにインストールされているか確認してください。',
    failed: '回答中に問題が起きました。',
    paused: '返信がないまま長く進めたので、いったん止めました。何か送っていただければ続けます。',
  },
  commands: { status: '進行中の作業', stop: '今の回答を止める', new: '新しい会話', help: '使い方' },
};

const zh: TelegramTexts = {
  paired: (name) => `${name}，已连接。告诉我你需要什么，我会在 Tessera 里完成。`,
  help: '直接写下你要做的事。我会在 Tessera 里开始工作、跟进并告诉你结果。置顶消息始终显示当前情况。\n\n我提问时，可以按按钮或直接回复。回复任意一条消息，就是在谈那项工作。\n\n/status 进行中的工作\n/stop 停止当前回答\n/new 开始新对话（工作会继续）',
  unsupported: '我能读取文字、照片和文件，请用其中一种发送。',
  fileFailed: '无法接收该文件。Telegram 机器人最多接收 20 MB 的文件。',
  newConversation: '已开始新对话。进行中的工作会继续。',
  stopped: '已停止。',
  nothingRunning: '我现在没有在回答。',
  noWork: '没有进行中的工作。',
  permission: '会话请求权限：',
  permissionCut: '请求内容过长，无法在此完整显示。要允许，请在 Tessera 中打开该会话。',
  allow: '允许',
  deny: '拒绝',
  allowed: '已允许',
  denied: '已拒绝',
  closed: '已处理',
  recommend: (label) => `我建议选“${label}”。`,
  active: '进行中',
  offline: '⏸ Tessera 已关闭',
  pullRequest: { running: 'CI 运行中', passed: 'CI 通过', failed: 'CI 失败', conflict: '有冲突', merged: '已合并', closed: '已关闭' },
  phases: { needs_user: '需要你决定', working: '工作中', checking: '正在核对结果', watching: '正在关注 PR', idle: '没有进展', done: '完成', dropped: '已放弃' },
  notices: {
    login: 'Claude Code 未登录。请在终端用 claude 登录后再发消息。',
    limit: '已达到 Claude 使用上限。正在运行的工作不受影响，请稍后再发。',
    busy: 'Claude 暂时没有响应，请稍后再发。',
    not_found: '无法启动 Claude Code。请确认运行 Tessera 的电脑上已安装。',
    failed: '回答时出现问题。',
    paused: '我已经在没有你回复的情况下进行了很久，所以先暂停。发任意消息即可继续。',
  },
  commands: { status: '进行中的工作', stop: '停止当前回答', new: '新对话', help: '使用方法' },
};

const TEXTS: Record<Language, TelegramTexts> = { en, ko, ja, zh };

export function getTelegramTexts(language: Language | undefined): TelegramTexts {
  return (language && TEXTS[language]) || en;
}
