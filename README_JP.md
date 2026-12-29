![BrowserPort Logo](./icons/logo.png)

BrowserPort は、Chrome 拡張機能とデスクトップ Agent を組み合わせて、ブラウザ映像/音声をローカルの映像制作アプリへ中継するためのツールです。

[English README](./README.md) | [Contributing](./contributing.md)

## 概要

- Chrome 拡張機能で Chrome タブのメディアをキャプチャします。
- デスクトップ `agent` がローカル WebSocket（既定: `ws://127.0.0.1:1844`）で受信します。
- Agent は以下へ出力します。
  - Windows: `Spout2`
  - macOS: `Syphon`
  - `NDI`（ホストに NDI Runtime がある場合）
- 出力先として OBS、VDMX6、その他 VJ/映像アプリを利用できます。

## フロー

BrowserPort は、Chrome の映像を拡張機能で取り込み、ローカル Agent で受信し、Spout2/Syphon/NDI として再送出します。

```mermaid
flowchart LR
  A[Chrome タブ] --> B[BrowserPort Chrome 拡張機能]
  B -->|WebSocket<br/>ws://127.0.0.1:1844| C[BrowserPort Agent]
  C --> D[Spout2 出力<br/>Windows]
  C --> E[Syphon 出力<br/>macOS]
  C --> F[NDI 出力<br/>NDI Runtime]
  D --> G[OBS / VDMX6 / VJアプリ]
  E --> G
  F --> G
```

## インストール

GitHub Releases から最新の配布物を取得してください。

- https://github.com/kamijin-fanta/browser-port/releases

Chrome Extension と Agent は必ず同じバージョンを使用してください。異なるバージョンは混在させないでください。

| コンポーネント | ファイル名例 |
| --- | --- |
| Agent（Windows MSI） | `browser-port-<version>-x86_64-pc-windows-msvc-unsigned.msi` |
| Agent（Windows 単体 EXE） | `browser-port-<version>-x86_64-pc-windows-msvc.exe` |
| Agent（macOS） | `browser-port-<version>-aarch64-apple-darwin-unsigned.dmg` |
| Agent（Linux） | `browser-port-<version>-x86_64-unknown-linux-gnu-linux-installer.tar.gz` |
| Chrome Extension | `browser-port-chrome-extension-<version>.zip` |

## クイックスタート

1. Release から取得した Agent をインストール、または起動します。
2. `chrome://extensions` を開き、デベロッパーモードを有効化して、解凍した拡張機能を読み込みます。
3. 拡張機能から配信を開始します。
4. 利用先アプリで BrowserPort の出力（Spout2/Syphon/NDI）を選択します。

## 補足

- macOS では Spout の代わりに Syphon を使用してください。
- NDI Runtime がない環境では NDI 出力のみ無効になり、BrowserPort 本体は起動可能です。

### この動画だけをローカルアプリから操作する（v1）

ページから移動するとそのタブの配信は終了します。ブラウザーの「戻る」でページが復元されても自動では再開しません。続けるには、復元したタブをもう一度割り当ててください。別のタブを選んだだけでは配信を停止しません。 別の候補を探しているときは、割り当て済みプレイヤーの「配信タブへ移動」で元のタブとウィンドウに戻れます。配信の割り当て直し・再生操作・権限の変更は行いません。

タブを割り当てた後、拡張機能で「この動画のローカル再生操作を許可」を押すと、同じパソコンの対応アプリから、その動画だけを再生・一時停止・シークできます。「許可を取り消す」、ページ移動、配信の差し替え、再接続で許可は引き継がれません。YouTube では同じプレイヤーのまま広告に切り替わった場合も、その動画の操作許可を取り消します。終了後は再度許可が必要です。許可しただけでは再生や出力は始まりません。 「速度変更も含めて許可」を別途押すと、対応Agent（`videoControlRateV1`）が現在の動画に新しい許可トークンを発行し、0.5〜2倍の速度変更も可能になります。従来の許可では速度変更不可。操作一覧の `rateAllowed:true` の行に限り `action:rate, rate:1.04` を受理し、移動・再生開始は行いません。1倍以外では固定速音声Watchを終了し、1倍へ戻すと新しい音声世代になります。新鮮な同一トークンの再生状態を確認してください。 「速度・ループ変更も許可」は対応Agent（`videoControlLoopV1`）で同じ動画の終端ループ設定も明示許可します。操作一覧の `loopAllowed:true` の行に `action:loop, loop:true`（解除はfalse）を送信し、新しい時計の `loop` を確認します。HTML動画のループ属性だけを切り替え、シーク・再生開始・出力切替は行いません。許可取消・差し替え・切断時は同じ要素に対する拡張機能自身の変更だけを戻し、外部の変更は上書きしません。DJ位置同期とは別の機能です。ほかのローカルアプリからの操作を隔離する仕組みではありません。旧制御プロトコルと映像視聴専用ソケットは変更していません。[連携仕様（英語）](README.md#local-capture-scoped-playback-control-v1)

「割当＋再生操作を許可」は現在タブを明示的に割り当て、その時点の同一動画について、同じPCからの通常の再生・一時停止・シークをまとめて許可する操作です。同一の動画とAgentの準備を最大5秒待ちます。許可できない場合は配信のみ開始し、許可を確認できない場合はその旨を表示します。広告や動画・ページ・タブ変更後には権限を引き継ぎません。速度やループは別途の許可が必要です。自動再生・本番出力は開始しません。

### 捕捉した映像のページヒント（v1）

ローカルの `/video-watch-v1` の一覧には、同一PCで明示捕捉した正規のHTTPS YouTube視聴ページの場合のみ、11文字の `youtubePageVideoId` が追加されることがあります。捕捉世代に紐付くページ文脈のヒントであり、現在デコード中の映像・音声の内容、一致や再生操作の許可、本番出力を証明するものではありません。捕捉の差し替え時は旧IDを引き継がず、旧クライアントは無視できます。この項目にはURL全体、他のクエリ・フラグメント、閲覧履歴を含めません。

### 捕捉した音声トラックの変更

同じ動画要素でも、捕捉した音声トラックが取り除かれたり差し替わったりした場合は、旧音声Watchを終了して取り除かれたトラックからのPCMを拒否します。選択済みの同じ動画で新しい生きたトラックが追加されると、新しい音声Watchとして捕捉可能になります。映像Watch・再生操作の許可・別Deckには影響しません。既に選択したトラックがなくなった間は旧音声グラフへフォールバックせず、前後のPCMを連結したりサンプル時計の連続性条件を緩めたりしません。[音声Watch仕様（英語）](README.md#capture-scoped-audio-watch-v1)
実Chromeの合成素材試験では、一時的に+5.766 ms遅れた時計が次の実PCMで−5.833 ms戻り、両区間ともPCM欠落0だった。既に選択済みのTrackProcessorに限り、同じ範囲の遅れを最大1バッファだけ発行せず保持し、次の実バッファが元の時計に戻ること・破棄数が不変であることを確認してから両方を発行する。期限切れ、別音源、欠落・重複等では旧Watchを終了する。不明な小さな部分欠落までは証明できず、実YouTube等での検証とは区別する。詳細は英語仕様を参照。

### 63秒の連続音声Watch

既に割り当て済みで再生中、映像と相関できる音声に限り、一覧の
`longCaptureV1:true` を確認したネイティブクライアントが
`captureSeconds:63` を明示指定できます。応答は63を返し、
Watchは最長70秒で終了します（従来の暗黙15秒/22秒上限・明示31秒/38秒上限は変更なし）。
同じソケットと世代のみを監視し、許可の更新、再接続、再生操作は行いません。
連続PCMの成立はクライアント側で確認する必要があります。
さらに長い単一の連続捕捉には、一覧のオプション
`continuousCaptureV1:{"minSeconds":60,"maxSeconds":383}` を確認してから
別形式の `audio-bind-continuous-v1` を使用します。選択した `playerId`、
`generation`、一覧の正確な `mediaIdentity`、60〜383の整数 `captureSeconds` を
指定し、`audio-bound-continuous-v1` が4項目すべてを返すことを確認してください。
旧Agentは新形式を拒否します。旧形式への自動切替、更新、別ソケットとの連結は不可。
寿命はbindから指定秒数+7秒、最大390秒に固定されます。追加のクライアントメッセージ、
対象変更、PCM欠落、読み取り遅延で終了し、既存の許可・再生時計の制約も維持します。
Agentはサンプル数・連続性や全曲一致を保証せず、クライアントで全PCMを確認する必要があります。
この機能は通信側のみで、拡張が自動で長時間捕捉を始めるものではありません。

67秒の合成Chrome診断はA/Bの連続時間と世代を記録し、途中で再接続しません。

合成PCMの実Agent回帰試験では、Aの差し替えで34秒時点に終了し、
従来のBペアWatchは38秒で終了、63秒指定のB Watchは正確で連続した
PCMを70秒の上限まで受け取ることを確認しました。
