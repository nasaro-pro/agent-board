# agent-board

[한국어](#한국어) · [English](#english)

---

## 한국어

Windows 작업 표시줄에서 **지금 어떤 AI 에이전트가 무엇을 하고 있는지** 한눈에 보는 프로그램입니다. Claude Code, Codex, Copilot CLI, Gemini CLI, OpenCode, Orca, VS Code·Cursor·Antigravity 같은 에디터, Claude 앱 같은 채팅 앱까지 한곳에 모읍니다.

- **작업 표시줄 버튼과 트레이 아이콘**: 누르면 바로 위로 현황판이 열리고, 바깥을 누르거나 Esc를 누르면 닫힙니다. 위·왼쪽·오른쪽 가장자리를 끌어 크기를 바꾸면(가장 작게 220×200) 다음에도 그 크기로 열립니다. Esc와 마우스 뒤로 버튼은 한 단계 뒤로(방 → 방 목록, 맨 위에서는 닫기), 앞으로 버튼은 뒤로 나온 곳으로 다시 들어갑니다. 모니터가 여럿이면 띄울 화면을 고를 수 있습니다(현황판 설정 탭이나 트레이 아이콘 오른쪽 클릭 → '현황판 띄울 화면': 누른 버튼이 있는 화면 / 화면 1 / 화면 2 …). 다른 화면을 고르면 그 화면의 오른쪽 아래에 열립니다.
- **색과 숫자 배지**: 주황이면 내 차례(승인이나 답을 기다림)가 그 개수만큼 있다는 뜻이고, 파랑이면 작업 중인 에이전트 수입니다. 모두 쉬면 회색, 로컬 서버가 응답하지 않으면 빨간 `!`입니다.
- **알림 팝업**: 에이전트가 내 답을 기다리거나 작업을 끝낼 때, 직접 만든 예약 작업이나 위키 정리가 실패할 때, 스크립트가 `notify.mjs`로 글을 올릴 때 화면 구석에 작은 카드가 뜹니다(현황판이 직접 그리며 키보드를 빼앗지 않음, 기본 2초, 최대 3개 쌓임). 누르면 그 알림의 방이 열립니다. 설정 탭에서 표시 시간(1~10초)·마우스 올리면 유지·띄울 화면을 바꾸고, 카드를 끌어 옮기면 그 자리를 기억합니다('위치 처음대로'로 되돌림). 사이드바가 떠 있으면 팝업 없이 사이드바에만 보입니다.
- **옆에 고정(사이드바)**: 📌를 누르면(또는 트레이 메뉴 '옆에 고정') 현황판이 늘 위에 떠 있는 긴 창이 됩니다. 위 칸은 알림, 아래 칸은 작업이고 가운데 경계를 끌어 나눕니다. 머리 부분을 끌어 옮기고 네 변과 모서리를 끌어 크기를 바꾸며(가장 작게 220×200), 자리와 고정 상태를 기억합니다(고정한 채 끄면 다음에도 고정으로 뜸). 알림 방이나 작업 칸의 세션을 누르면 사이드바 전체가 그 화면이 됩니다(Orca 세션은 위에 정보, 가운데 대화, 맨 아래 입력창). 위쪽 작은 버튼으로 앱·자동화·사용량·설정을 창 전체에 띄웁니다. ←·Esc·마우스 뒤로 버튼으로 한 단계씩 돌아오고, 앞으로 버튼으로 다시 들어갑니다.
- **안 읽은 알림 숫자**: 아이콘 오른쪽 위에 빨간 원으로 보입니다(10개부터 `9+`). 현황판 맨 위 📌 왼쪽의 작은 ✓✓ 버튼을 누르면 쌓인 알림이 모두 읽음이 됩니다(기록과 방은 그대로).

### 현황판

| 탭 | 보여 주는 것 |
|---|---|
| **작업** (파랑) | 세션을 상태별로 보여 줍니다: **작업 중 · 내 차례 · 쉬는 중**(답은 끝났고 창은 열림) · **닫힘**(오늘 또는 최근 1~24시간). 줄마다 제목, 모델, 계정, 시작 위치(Orca 채팅, 터미널, VS Code 확장, 자동 실행…), 폴더가 나옵니다. → 를 누르면 그 세션이 돌던 원래 앱을 띄웁니다(Orca는 그 채팅 탭·터미널·봇 채팅으로 바로, 다른 앱은 그 창, 닫힌 세션은 그 앱에서 다시 열기 — 터미널 CLI는 새 터미널 창에서 이어 열기, 에디터 확장의 Claude Code 대화는 그 에디터에서 폴더와 그 대화 탭까지). 팝업은 닫히지 않습니다. Orca 세션은 줄을 펼치면 최근 대화와 입력창이 나와 여기서 바로 메시지를 보냅니다(`보내기`는 지금 턴 뒤에, `끼어들기`는 지금 하는 일에 바로). |
| **알림** (장미) | 카톡처럼 방 목록입니다. AI 세션마다 방(알림이 온 세션), `자동화` 방(실패), 스크립트가 만든 방이 생기고, 마지막 소식 순입니다. 승인·답을 기다리는(내 차례) 세션은 작업에서 다루므로 그동안 그 방은 이 목록에서 빠지고, 작업에서 그 세션을 열면 그 방의 알림이 읽음이 됩니다. 방에 들어가면 알림이 위에서 아래로 쌓여 최신이 맨 아래입니다. AI 방은 최근 대화를 말풍선(내 글은 노랑)으로 보여 주고, Orca 세션이면 맨 아래 입력창으로 보냅니다. 링크는 기본 브라우저로 엽니다. 방을 열면 읽음, `나가기`는 목록에서만 빼며(새 알림이 오면 다시 뜸) 기록은 지우지 않습니다. 설정 탭의 알림 스위치를 끄면 그 팝업과 방 기록이 둘 다 꺼집니다. |
| **앱** (보라) | 이 PC에 설치된 AI 앱과 에이전트 CLI를 찾아 켜짐·꺼짐으로 나눕니다(Antigravity는 Claude Code를 쓰는 Antigravity IDE). VS Code 계열 에디터의 Claude Code·Codex 확장 세션은 실제로 돈 에디터(VS Code, Antigravity IDE, Cursor…)로 표시하고 그 에디터로 다시 엽니다. 켜진 앱은 창 수와 열린 세션 수, `앞으로` 버튼을, 꺼진 앱은 `열기` 버튼을 보여 줍니다(앱은 시작 메뉴로, CLI는 자기 터미널 창으로 켭니다). |
| **자동화** (초록) | Orca 자동화·봇, 작업 스케줄러 작업(직접 만든 작업은 위에, 프로그램이 등록한 업데이트 작업 등은 맨 아래 접힌 칸에), Claude 앱 예약 작업(`열기`로 앱에서 관리), (허브가 있으면) 위키 정리입니다. 상태, 일정, 다음·마지막 실행을 보여 주고 `켜기` · `끄기` · `지금 실행`을 할 수 있습니다(끄기와 실행은 한 번 더 눌러 확인). |
| **사용량** (청록) | 설치된 AI마다, 계정마다 구독 한도 사용률을 막대로 보여 줍니다(5시간·주간·월간 등, 초기화 시각 포함). 값이 없으면 이유를 적습니다. 맨 아래 띠에는 AI마다 지금 쓰는 계정의 값이 늘 보입니다. Orca가 켜져 있으면 Orca가 읽은 값(`orca account list`)을 쓰고, 꺼져 있으면 세션 파일에 남은 값만 씁니다. |
| **설정** (회색) | 알림(내 차례·작업 끝·다른 PC), 자동 실행 보이기, 띄울 화면. 허브가 있으면 그 PC에만 적용되는 허브 설정도 나옵니다: 모든 AI에 넣는 **의도 확인 단계 1~5**(1 = AI 원래대로, 2 = 큰 갈림길만 묻기, 3 = 확정 안 된 것은 묻기, 4 = 세부까지 묻고 요약 확인, 5 = 모든 것이 정해져야 실행), 한국어 답변 규칙과 답변 형식 규칙 켜기·끄기, 위키 정리·검색 주입 설정. 규칙을 바꾸면 허브의 `install-rag-hooks.mjs --rules`가 각 AI의 지침 파일을 바로 고치고, 매 메시지 훅은 다음 메시지부터 새 값을 씁니다. 값은 `<허브>/config/pc/<PC>.json`에 저장됩니다. |

#### 상태와 한도를 아는 방법

| 대상 | 방법 |
|---|---|
| Orca 안 에이전트 | `orca agent list`(정확한 상태), Orca 세션 DB(어느 세션인지, 읽기만) |
| Claude Code | `~/.claude/projects/**.jsonl` 기록과 `<설정 폴더>/sessions/<pid>.json`(열린 세션, 계정) |
| Codex · Copilot CLI · Gemini CLI | 각 세션 파일(`~/.codex/sessions`, `~/.copilot/session-state`, `~/.gemini/tmp`) |
| OpenCode | `~/.local/share/opencode/opencode.db`(읽기만) |
| 앱 | 프로세스 목록(15초마다) |
| Claude 한도 | Claude Code 상태줄 입력의 `rate_limits`입니다. 서버가 상태줄 명령이 있는 Claude 설정을 찾아 그 명령을 `claude-statusline.mjs`로 감쌉니다. 원래 명령은 그대로 실행되고, 상태줄이 없는 설정은 건드리지 않습니다(그때 Claude 한도는 `--`). 상태줄은 터미널 화면에만 있어서, Claude Code를 터미널에서 한 번은 써야 값이 들어옵니다. |
| Codex · Copilot 한도 | 세션 파일에 남은 `rate_limits` · `quotaSnapshots` |
| 그 밖의 한도(Antigravity · Cursor · Copilot · Gemini · Grok…)와 계정별 값 | Orca가 켜져 있으면 Orca가 직접 읽어 화면 아래에 보여 주는 값(`orca account list`)을 그대로 가져옵니다. agent-board는 로그인 정보를 읽거나 회사 서버에 묻지 않습니다. Orca가 없으면 세션 파일에 남은 Claude·Codex·Copilot 값만 보이고 나머지는 `--`입니다. ChatGPT 앱과 Microsoft Copilot 앱은 어느 쪽에도 값이 없습니다. |

Orca 밖 CLI의 승인 대기는 정확히 알 수 없습니다. 도구를 부른 뒤 2분 넘게 기록이 멈추면 "쉬는 중"으로 바뀌고 "승인 대기일 수 있음"이 붙습니다.

### 알림 통로 (`notify.mjs`)

어떤 스크립트든 한 줄로 알림 방에 글을 올립니다. 현황판 서버가 꺼져 있어도 저장되고, 켜지면 몇 초 안에 방과 팝업에 나옵니다.

```powershell
node notify.mjs --room news --room-title "뉴스" --icon news --title "새 소식 3건" --file summary.md
node notify.mjs --room auto --title "백업: 실패" --text "디스크가 가득 찼어요"
```

`--room`(방 id, `auto`는 자동화 방) · `--room-title`(목록에 보일 이름) · `--icon`(`auto` `chat` `news` `bot` `alert` `info`) · `--title` · `--text` 또는 `--file`(`-`면 표준 입력, `**굵게**`·`- 항목`·`> 인용`·링크 표시) · `--no-wiki`(허브가 있을 때 위키 기록에서 빼기).

화면을 잠깐 써야 하는 스크립트는 먼저 물을 수 있습니다: `POST /api/ask`에 `{ title, body, buttons: [{ id, label }], seconds, raise }`(헤더 `X-Agent-Board: 1`)를 보내면 버튼과 남은 시간이 있는 카드가 뜨고(사이드바가 떠 있어도), `GET /api/ask?id=`로 답(`answer`)이나 시간 초과(`expired`)를 받습니다. `raise`에 프로그램 이름을 주면 첫 버튼을 눌렀을 때 그 창을 앞으로 올립니다(눌린 순간에만 Windows가 허락함).

### 필요한 것

- Windows 10/11
- [Node.js](https://nodejs.org/) 22.5 이상(`node`가 PATH에 있어야 함)
- WebView2 Runtime(Windows 11에는 들어 있음. Windows 10은 [여기](https://developer.microsoft.com/microsoft-edge/webview2/)에서 설치)
- .NET Framework 4.6.2 이상(Windows에 들어 있음)
- 처음 설치할 때 인터넷: WebView2 SDK DLL을 nuget.org에서 한 번 받습니다(SHA-256 확인).

### 설치

```powershell
git clone https://github.com/nasaro-pro/agent-board "$env:USERPROFILE\agent-board"
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\agent-board\install.ps1"
```

설치 스크립트가 하는 일:

1. 작업 표시줄 프로그램을 `%LOCALAPPDATA%\AgentBoard`에 빌드합니다.
2. 로그온 때 시작하도록 작업 스케줄러에 `AgentBoard`를 등록합니다(로컬 서버 `127.0.0.1:47393`은 이 프로그램이 띄웁니다). `AgentBoard-Watch`도 등록합니다. 5분마다 확인해서 프로그램이 꺼졌으면 다시 켜고, 멈췄으면 껐다 켭니다. 트레이 메뉴의 **끝내기**로 끄면 다음 로그온까지 켜지 않습니다.
3. 시작 메뉴에 "Agent Board" 바로 가기를 만듭니다.
4. 지금 실행하고, 트레이 아이콘을 시계 옆에 꺼내 두고, 작업 표시줄 고정을 시도합니다. Windows는 프로그램이 스스로 고정하는 공식 방법을 막아 두었습니다. 고정이 안 되면 작업 표시줄의 AgentBoard 버튼을 오른쪽 클릭 → **작업 표시줄에 고정**을 누르세요.

다시 실행해도 안전합니다(업데이트할 때도 같은 명령). 고정을 시도하지 않으려면 `-NoPin`을 붙이세요.

### llm-wiki와 함께 쓰기 (여러 PC)

[llm-wiki](https://github.com/nasaro-pro/llm-wiki)가 설치된 PC(`~/.agents`)에서는 자동으로 켜집니다.

- 각 PC의 현황을 비공개 저장소의 `live/<PC>.json`으로 올리고, 다른 PC의 현황도 함께 보여 줍니다(동기화 때문에 3~10분 늦습니다). PC 칩으로 골라 봅니다.
- 다른 PC의 자동화도 켜고 끄거나 실행할 수 있습니다. 요청은 `live/commands/<PC>/`로 올라가고 그 PC가 다음 동기화 때 실행합니다.
- 자동화 탭에 위키 정리와 허브 작업(`AI-Agents-*`)이 나오고, 세션 제목은 llm-wiki 기록을 씁니다. Cursor, VS Code Copilot, Antigravity 대화도 llm-wiki가 기록한 것으로 보여 줍니다.

허브 위치는 `AGENT_BOARD_HUB`(또는 `AI_HUB_DIR`) 환경 변수로 바꿀 수 있고, `AGENT_BOARD_HUB=none`이면 쓰지 않습니다. 각 PC에 설치는 따로 해야 합니다.

### 저장하거나 올리는 것

- 이 PC에만: `state/`(허브가 있으면 허브의 `state/`) 안의 한도 기록, 알림 설정, 요청 처리 기록, 알림 방(`state/inbox/`, 방마다 `.jsonl`, 지우지 않음)과 질문(`state/asks.json`, 1시간 보관), 그리고 `%LOCALAPPDATA%\AgentBoard`(창 크기, 사이드바 자리, 팝업 설정, WebView2 데이터).
- 허브(llm-wiki)가 있으면 AI 방 밖의 알림(요약·보고)은 위키 원본 `raw/<PC>/알림/<YYYY-MM>.md`에도 최신이 맨 위로 적히고(비밀값 가림), 위키 정리가 쓸 만한 정보를 주제 페이지에 녹입니다.
- 허브가 있을 때만 비공개 저장소로: 세션 제목, 마지막 답변 앞부분(240자, 비밀값 가림), 폴더, 모델, 계정 이름(이메일은 `ab***@도메인`), 앱 이름과 개수, 한도, 자동화 상태. 명령줄, 창 제목, 프로세스 번호는 올리지 않습니다.
- 서버는 `127.0.0.1`에서만 열립니다. 바꾸는 요청은 JSON 본문과 `X-Agent-Board` 헤더가 있어야 해서 다른 웹페이지가 보낼 수 없습니다.

### 제거

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\agent-board\uninstall.ps1"
```

프로그램과 서버를 멈추고, 작업 스케줄러 항목과 바로 가기를 지우고, 감쌌던 Claude 상태줄 명령을 원래대로 되돌리고, `%LOCALAPPDATA%\AgentBoard`를 지웁니다. 작업 표시줄 고정은 직접 풀어 주세요.

### 문제 해결

- 아이콘이 빨간 `!`: 서버가 응답하지 않는 상태입니다. `logs/agent-board.log`(허브가 있으면 허브의 `logs/`)를 보세요. 서버가 꺼졌으면 프로그램이 다시 띄우고, 켜져 있는데 5분 동안 응답이 없으면 새 서버로 교체합니다.
- 프로그램 로그: `%LOCALAPPDATA%\AgentBoard\tray.log`
- 브라우저로 보기: <http://127.0.0.1:47393>
- 포트 바꾸기: `install.ps1 -Port 47400`(서버는 `AGENT_BOARD_PORT` 환경 변수)

### 구성

| 파일 | 하는 일 |
|---|---|
| `server.mjs` | 로컬 서버: 현황판 화면과 `/api/*` |
| `lib/live.mjs` | 이 PC의 스냅숏, 허브 게시, PC 사이 요청 |
| `lib/transcripts.mjs` | 세션 파일을 새로 붙은 부분만 읽기: 모델, 시작 위치, 상태, 날짜별 토큰, 한도 |
| `lib/orca.mjs` · `apps.mjs` · `usage.mjs` · `automations.mjs` · `events.mjs` | Orca, 실행 중인 앱, 한도, 자동화, 알림 |
| `lib/statusline.mjs` · `claude-statusline.mjs` | Claude 상태줄 감싸기와 한도 기록 |
| `lib/inbox.mjs` · `lib/asks.mjs` · `notify.mjs` | 알림 방(저장·읽음·나가기·자동화 실패·위키 기록), 질문 카드, 스크립트용 알림 통로 |
| `public/` | 현황판 화면(HTML·CSS·JS, 빌드 없음) |
| `tray/AgentBoard.cs` · `tray/build.ps1` | 작업 표시줄 프로그램(C#, WebView2)과 빌드 |
| `install.ps1` · `uninstall.ps1` | 설치와 제거 |

로고(`public/logos/`)는 [simple-icons](https://simpleicons.org)(CC0 1.0)이고 상표는 각 회사의 것입니다. 나머지는 글자 표시입니다.

---

## English

See **what every AI agent is doing right now** from the Windows taskbar: Claude Code, Codex, Copilot CLI, Gemini CLI, OpenCode, Orca, editors (VS Code, Cursor, Antigravity) and chat apps (the Claude app and others), in one place.

- **A taskbar button and a tray icon.** Click either and the board opens right above it. Click anywhere else or press Esc to close it. Resize it by its top, left and right edges (down to 220×200), and it keeps that size. Esc and the mouse's back button go back a step (a room → the room list, then close); the forward button goes back into what you left. With several monitors, pick where it opens (the board's Settings tab, or right-click the tray icon → the screen of the button pressed / screen 1 / screen 2 …); another screen gets it in its bottom-right corner.
- **Colour and count badge.** Amber with a number means that many agents wait for you (approval or an answer). Blue with a number counts the agents working. Grey means all rest, and a red `!` means the local server does not answer.
- **Pop-ups** when an agent waits for you or finishes, when one of your scheduled tasks or the wiki ingest fails, and when a script posts with `notify.mjs`: a small card in a corner of the screen, drawn by the app without taking the keyboard (2 s by default, up to three stacked). Click one to open its room. The Settings tab sets how long (1–10 s), whether it stays under the pointer, and the screen; drag a card to move them all, and the place is kept (`위치 처음대로` puts it back). While the pinned window is shown there are no pop-ups.
- **Pinned window.** The 📌 button (or the tray menu) turns the board into a tall window that stays on top: notices above, work below, the bar between them dragged to share the height. Move it by its header, size it by any edge or corner (down to 220×200); its place and the pinned state are kept, and a board left pinned comes back pinned. A notice room or a session under work opens over the whole window (an Orca session: details on top, the conversation in the middle, the input at the bottom). Small buttons on top show apps, automations, usage and settings over the whole window. ←, Esc and the mouse's back button go back a step; the forward button goes back in.
- **Unread notices** as a red count at the icons' top right (`9+` from ten). The small ✓✓ button left of the 📌 marks them all read (the notices and rooms stay).

### The board

| Tab | Shows |
|---|---|
| **Work** (blue) | Sessions by state: **working · your turn · idle** (answered, still open) · **closed** (today or the last 1–24 h). Each row has the title, model, account, where it started (Orca chat, terminal, VS Code extension, automated run…) and the folder. The → button brings up the app the session ran in (straight to Orca's chat tab, terminal or bot chat; another app's window; a closed session reopened in its app, a terminal CLI resumed in a new terminal window, a Claude Code conversation from an editor extension opened in that editor, folder and conversation tab), and the board stays open. Expand an Orca session to see its latest messages and send one from here (send queues behind the running turn; steer reaches it now). |
| **Notices** (rose) | Rooms like a chat app's: one per AI session that told you something, the `자동화` room (failures), and rooms scripts create. They go by their last notice. A session waiting for you is handled under Work, so its room leaves this list meanwhile, and opening the session there marks the room read. Inside a room notices run top to bottom, newest last; an AI room shows the session's latest messages as bubbles (yours yellow), and an Orca session gets an input at the bottom. Links open in the default browser. Opening a room marks it read; Leave takes it off the list (a new notice brings it back) and keeps its notices. The Settings tab's notification switches turn off both the pop-up and the room's record. |
| **Apps** (violet) | AI apps and agent CLIs installed on the PC, split into running and off. Running ones show windows and open sessions with a button to bring them forward; off ones get an Open button (apps through the Start menu, CLIs in their own terminal window). |
| **Automations** (green) | Orca automations and bots, scheduled tasks (your own on top; the ones programs register for themselves, such as updaters, folded at the bottom), Claude desktop scheduled tasks (`Open` manages them in the app), and (with a hub) the wiki ingest. Each shows its state, schedule, and next and last run, with on / off / run now (off and run ask for a second click). |
| **Usage** (cyan) | Subscription limit bars for every installed AI and every account (5-hour, weekly, monthly…) with reset times, or why there is no number. The strip at the bottom always shows the account in use for each AI. With Orca running it uses what Orca reads (`orca account list`); without it, what session files hold. |
| **Settings** (grey) | Notifications (your turn, finished, other PCs), showing automated runs, the screen to open on. With a hub, also the hub's settings for this PC only: the **intent-check level 1–5** every AI gets (1 = the AI's own behaviour, 2 = ask only at big forks, 3 = ask about anything not settled, 4 = also ask about details and confirm a summary, 5 = nothing runs until everything is decided), the Korean-reply and answer-format rules on or off, and the wiki ingest and retrieval settings. A rule change runs the hub's `install-rag-hooks.mjs --rules`, which rewrites each AI's instruction file at once; the per-message hooks use the new value from the next message. Values are saved in `<hub>/config/pc/<PC>.json`. |

Where it reads things from: Orca's CLI and its session database (read-only); Claude Code's transcripts and `sessions/<pid>.json`; the session files of Codex, Copilot CLI and Gemini CLI; OpenCode's database (read-only); the process list. Claude's limits come from the `rate_limits` Claude Code passes to its status line. The server wraps the status line command of each Claude config that has one with `claude-statusline.mjs`, which records them and still runs the original command. Configs without a status line are left alone, and Claude then shows `--`. Status lines exist only in terminals, so use Claude Code in a terminal once for values to appear. Codex and Copilot limits come from their session files. With Orca running, every AI's limits for every account come from what Orca already reads for its own status bar (`orca account list`). agent-board never reads sign-in tokens or asks providers itself; without Orca, other limits show `--`.

### Notices from scripts (`notify.mjs`)

Any script posts to a room with one line. It is saved even while the server is down and shows up within seconds once it runs.

```powershell
node notify.mjs --room news --room-title "News" --icon news --title "3 new items" --file summary.md
node notify.mjs --room auto --title "Backup: failed" --text "The disk is full"
```

`--room` (an id; `auto` is the automations room), `--room-title`, `--icon` (`auto` `chat` `news` `bot` `alert` `info`), `--title`, `--text` or `--file` (`-` for standard input; `**bold**`, `- items`, `> quotes` and links are shown), `--no-wiki` (keep it out of the wiki record with a hub).

A script that needs the screen for a while can ask first: `POST /api/ask` with `{ title, body, buttons: [{ id, label }], seconds, raise }` (header `X-Agent-Board: 1`) shows a card with the buttons and the time left (also over the pinned window), and `GET /api/ask?id=` returns the `answer` or `expired`. With `raise` (a program name) the first button also brings that program's window forward (Windows allows it only at the click).

### Requirements

Windows 10/11; [Node.js](https://nodejs.org/) 22.5+ on PATH; the WebView2 Runtime (built into Windows 11); .NET Framework 4.6.2+ (built into Windows). The first install downloads the WebView2 SDK DLLs once from nuget.org and checks their SHA-256.

### Install

```powershell
git clone https://github.com/nasaro-pro/agent-board "$env:USERPROFILE\agent-board"
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\agent-board\install.ps1"
```

The installer:

1. builds the taskbar app into `%LOCALAPPDATA%\AgentBoard`;
2. registers the `AgentBoard` scheduled task, which starts it at logon (the app starts the local server on `127.0.0.1:47393`), and `AgentBoard-Watch`, which checks every 5 minutes: it starts the app again when it is gone and restarts it when it hangs. After **끝내기** (Quit) in the tray menu it stays closed until the next logon;
3. adds a Start menu shortcut;
4. starts it, keeps its tray icon visible, and tries to pin it to the taskbar. Windows offers programs no official way to pin themselves: if it does not stick, right-click the AgentBoard button on the taskbar → **Pin to taskbar**.

Run it again to update. Add `-NoPin` to skip pinning.

### With llm-wiki (several PCs)

On a PC with [llm-wiki](https://github.com/nasaro-pro/llm-wiki) (`~/.agents`) this turns on by itself:

- Each PC publishes its snapshot to `live/<PC>.json` in your private repository, and the board shows every PC (3–10 minutes behind, as syncing goes).
- You can switch another PC's automations on or off, or run them; requests travel through `live/commands/<PC>/`.
- The automations tab adds the wiki ingest and the `AI-Agents-*` tasks.
- Titles, and Cursor, VS Code Copilot and Antigravity chats, come from llm-wiki's archive.

Set `AGENT_BOARD_HUB` (or `AI_HUB_DIR`) to point elsewhere, or `AGENT_BOARD_HUB=none` to stay local. Install on each PC.

### What it keeps or publishes

- **On this PC only:** limit records, notification settings, request results, the notice rooms (`state/inbox/`, one `.jsonl` per room, never deleted) and questions (`state/asks.json`, kept an hour) under `state/` (the hub's `state/` when there is a hub), and `%LOCALAPPDATA%\AgentBoard` (window size, pinned place, pop-up settings, WebView2 data).
- **With a hub (llm-wiki):** notices outside the AI rooms (summaries, reports) are also written to the wiki's raw record `raw/<PC>/알림/<YYYY-MM>.md`, newest first and with secrets masked, and the wiki ingest folds what is useful into its topic pages.
- **To your private repository, only with a hub:** session titles, the start of the last reply (240 characters, secrets masked), folders, models, account names (emails shown as `ab***@domain`), app names and counts, limits, and automation states. Command lines, window titles and process ids are never published.
- **The server:** it listens on `127.0.0.1` only. Changes need a JSON body and the `X-Agent-Board` header, so other web pages cannot send them.

### Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\agent-board\uninstall.ps1"
```

This stops the app and the server, removes the scheduled tasks and the shortcut, and restores the Claude status line commands it wrapped. It also deletes `%LOCALAPPDATA%\AgentBoard`. Unpin the taskbar button yourself.

### Troubleshooting

- Red `!` on the icon: the server does not answer. See `logs/agent-board.log` (the hub's `logs/` with a hub). The app starts the server again when it is gone, and replaces one that has not answered for 5 minutes.
- App log: `%LOCALAPPDATA%\AgentBoard\tray.log`. In a browser: <http://127.0.0.1:47393>.
- Another port: `install.ps1 -Port 47400` (the server reads `AGENT_BOARD_PORT`).

Logos in `public/logos/` are from [simple-icons](https://simpleicons.org) (CC0 1.0); the brands belong to their owners. Other agents are drawn as letter marks. MIT License.
