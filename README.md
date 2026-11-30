# slide

[Slidev](https://sli.dev)のKota・Biimテーマと、読み上げ付きMP4を生成するCLI。`slidev-theme-kota`は従来どおりGitHubから導入できる。

- フォントは同梱のUDEV Gothic (SIL OFL 1.1)。Google Fontsを参照しない
- 本文が収まらないページは文字サイズを自動で縮小する。タイトルの大きさは固定
- 日本語の改行位置はBudouXで決める。数式、コード、図は分割しない
- 表紙以外にページ番号と、最終ページまでの進み具合を示す下部の進捗バーを表示する
- 数式はKaTeX (`$...$` / `$$...$$`)

公開サンプルは [Slidev サンプル](https://yashikota.github.io/slide/) から選べる。原稿はKotaが [`example.md`](./example.md)、Biimが [`examples/biim.md`](./examples/biim.md)。

## CLI

```sh
pnpm install
pnpm exec playwright-chromium install chromium
pnpm slide export example.md --output research.pdf
pnpm slide export examples/biim.md --format png --output biim-frames
```

`slide export` の既定はPDF。PNG、PPTX、編集可能なPPTX、Markdownも `--format` で選べる。PDFのページ範囲は `--per-slide --range 1,3-4` で指定できる。詳しくは `pnpm slide export --help` を参照。

CLIにはGo 1.22以降、Node.js、Chromiumが必要。チェックアウトのルートで `go build ./cmd/slide` を実行すると、`slide` バイナリを作成できる。バイナリをチェックアウトの外に置く場合は、依存関係をインストール済みのチェックアウトを `SLIDE_HOME` に指定する。

## SlidevからMP4を作る

```sh
aoikane serve --listen 127.0.0.1:8080
```

MP4の生成には[Aoikane](https://github.com/a-kaibu/aoikane)と`libx264`付きのFFmpegを使う。英語を使う場合はAoikaneのリポジトリで `python scripts/prepare-english.py` を実行し、用意したディレクトリを `aoikane serve --english-assets /path/to/aoikane/assets/english` に渡す。Aoikaneは描画中も起動したままにする。

```sh
pnpm slide export --video example.md -o talk-ja.mp4
pnpm slide export --video examples/biim.md -o talk-en.mp4
pnpm slide export --video ../carelab/mtg/YYMMDD-XXX/slide-ja.md
```

`-o` を省略すると、原稿と同じディレクトリに同名のMP4を出力する。最後の例では `slide-ja.md` と同じ場所に `slide-ja.mp4` を作る。

言語はfrontmatterの `lang: ja` / `lang: en` から読み取る。既定の声は日本語が `aoi`、英語が `en-alba`。`--voice akane` などで変更できる。Aoikaneを別ポートで起動した場合は `--aoikane-url` を指定する。認証を有効にした場合は `AOIKANE_TOKEN` を設定する。`--silent` では音声合成をスキップする。

各スライド末尾のノートを読み上げる。クリックと読み上げを同期するには、対応するクリックの前に `[click]`、`[click:3]`、`[click+2]` を置く。Kotaではマーカーまでの複数行を同じ区間で読む。Biimではマーカーのない新しい行も1クリックとして扱い、その行をセリフ欄に表示する。

```md
<!--
まず、処理の入力を説明します。
[click] ここで結果の図を表示します。
-->
```

読み上げと余韻の合計から各クリックの表示時間を決める。無音のクリックも `--hold` で指定した秒数は表示する。既定では30 fps、横1920 px、最短0.8秒、読み上げ後の余韻0.25秒。動画のオプションは `pnpm slide export --video --help` で確認できる。

描画中に後続2枚までの読み上げを先行準備し、最大2枚分を同時に合成する。ページ遷移や動画全体の時刻を使うタイマーを維持するため、描画は1つのChromiumページでスライド順に進める。

試験的に `slide export --video example.md --render-workers 4` で、独立したChromiumページを最大4つ使ってスライドを並列描画できる。各ページで直前のスライドを再現してページ遷移を描画し、Biimのタイマーとスプリットには動画全体の時刻を使う。既定値は1。独自のVue部品などにスライド間で共有する状態がある場合は、既定の値を使う。

Chromiumで通常のスライド表示を開き、`v-click`やページ遷移を進める。CSS・Web Animations、インラインSVGのSMIL、読み込み可能なGIF画像、再生中またはautoplayの動画要素は動画の時刻に合わせて描画する。埋め込み動画の映像を取り込み、音声トラックにはAoikaneの読み上げを使う。

原稿に `v-motion` があるページでは、全フレームでタイマーと `requestAnimationFrame` を進める。CanvasやVue部品内の独自アニメーションにも同じ処理を適用するには、ページに `video-motion: true` を置く。Vue部品から動画の経過時間を直接使う場合は、`window` の `slidev-video-time` イベントの `detail` でミリ秒を読める。外部iframe、CSS背景のアニメーションGIF、外部入力に依存するアニメーションは対応範囲外。静止区間では画像を再利用するので、読み上げと同じ長さだけブラウザーを動かす必要はない。

### 実時間で録画する

```sh
pnpm slide export --video --realtime ../carelab/mtg/YYMMDD-XXX/slide-ja.md --voice KotonohaAoi_ns_48
pnpm slide export --video --realtime slides.md --range 3,5-8 -o part.mp4
AOIKANE_MAX_RENDERS=4 aoikane serve --listen 127.0.0.1:8080   # 並列合成する場合
pnpm slide export --video --realtime slides.md --realtime-workers 6 --speech-workers 4
```

上のフレーム単位の描画は、GIFなどが動くページで全フレームのPNGを書き出すので、ディスクとメモリを多く使う。`--realtime` ではPNGを書き出さず、ブラウザーの画面をそのままFFmpegへ流す。

1. 先に全ページの読み上げを合成する。`--speech-workers` (既定2) 枚分を同時に合成する。ノートを `[click]` で区切り、k番目の区間をk回クリックした後に読む。区間の長さは読み上げと余韻の合計、無音のクリックは `--hold`
2. 合成が終わるとログに `Narration ready` と出る。録画中はAoikaneを使わないので、ここで止めてよい
3. 録画の前に各ページを最後のクリックまで一度表示し、Viteの変換と画像の読み込みを済ませ、クリック数を数える
4. ページごとにChromiumを通常の速度で動かし、画面をJPEGでFFmpegへ流してH.264のクリップにする。予定の時刻にクリックを進める。`--realtime-workers` (既定2、最大8) 枚を別々のタブで同時に録画する。各タブは前のページの最後のクリックを表示してから録画を始めるので、ページ遷移も順に撮った場合と同じになる
5. 書き込みが遅れたときは直前の画面を繰り返し、クリップのフレーム数を予定どおりに保つ。そのため音声とクリックの時刻はずれない
6. クリップを再エンコードせずにつなぎ、読み上げを重ねて固定フレームレートのMP4にする

GIF、CSSアニメーション、動画は、ブラウザーでの実際の再生をそのまま記録する。録画には、動画の長さを `--realtime-workers` で割った程度の時間がかかる。`--range` は録画するページの番号(表紙を1とする)で、試し撮りに使う。Biimのタイマーとスプリットは動画の時刻に合わせないので、Biimではフレーム単位の描画を使う。

読み上げとページのクリップは `<出力先>/.cache/<出力名>/` に残る。次の実行では、文やページが変わったものだけを作り直し、残りは再利用してつなぎ直す。ページのクリップは、ページの原稿、参照する画像などのファイル、デッキ全体のCSS・テーマ、直前のページ、読み上げの長さが同じなら再利用する。使われなくなった断片は削除する (`--range` のときは削除しない)。Aoikaneを更新したときやキャッシュを捨てたいときは `--rebuild` を付ける。

Aoikaneが声の名前 `aoi` を受け付けない場合は、`--voice KotonohaAoi_ns_48` のようにIDで指定する。IDは `curl http://127.0.0.1:8080/v1/voices` で確認できる。

## テーマを選ぶ

プレビューと動画出力は、どちらも原稿のfrontmatterにある `theme:` を使う。

KotaとBiimのプレビューでは、←・→を短く押すとクリックが1段進み、長押しするとページ単位で連続して進む。

| テーマ | リポジトリの `examples/` 直下に置いた原稿のfrontmatter |
| --- | --- |
| Kota | `theme: ../` |
| Biim | `theme: ../themes/biim` |

テーマの相対パスは原稿の場所を基準にする。既存のプロジェクトでインストール済みのKotaテーマを使う場合は、従来の `theme: kota` を使える。

```sh
pnpm exec slidev examples/biim.md
```

Biimには本文、タイトル、セリフ、アイコン、スプリット表、タイマーの枠がある。frontmatterの `title` と `genre` は右下、各ページの `est` (秒数または `m:ss`) はスプリット表に表示する。プレビューでは `s` でタイマーを開始・停止し、停止中に `r` でリセットする。MP4では動画の経過時間でタイマーとスプリットを進める。移植元は [biim-slide](https://github.com/yashikota/biim-slide)。[MITライセンス](./themes/biim/LICENSE)を同梱している。

## 使い方

### 1. プロジェクトを用意する

Slidev本体とテーマをdevDependenciesに入れる。テーマはGitHubから直接取り込む。

```bash
pnpm add -D @slidev/cli playwright-chromium github:yashikota/slide
```

更新を固定したい場合はコミットを指定する。

```bash
pnpm add -D github:yashikota/slide#<commit>
```

`package.json` の最小構成は次のとおり。`playwright-chromium` はPDFやPNGの出力に使う。

```json
{
  "scripts": {
    "dev": "slidev slides.md --open",
    "build": "slidev build slides.md",
    "export": "slidev export slides.md"
  },
  "devDependencies": {
    "@slidev/cli": "^53.0.0",
    "playwright-chromium": "^1.64.0",
    "slidev-theme-kota": "github:yashikota/slide"
  }
}
```

### 2. 原稿のfrontmatterでテーマを指定する

`theme: kota` と `lang` だけでよい。表紙に日付を出す場合は `date` も書く。`colorSchema: light`、`aspectRatio: 16/9`、`canvasWidth: 1280`、フォント設定はテーマの既定値になる。

```yaml
---
title: キャッシュでAPIを10倍速くした話
theme: kota
lang: ja
date: 2026/11/19
---
```

英語版は `lang: en` にする。`<html lang>` が変わるだけで、見た目は同じ。

### 3. 原稿を書く

1ページは「`##` のタイトル」「本文」「`<!-- -->` の読み上げ原稿」の3点セットで書き、`---` だけの行でページを区切る。1ページ目は自動で表紙(`cover`)になる。表紙は `##` のタイトルを中央に大きく置き、その直下に frontmatter の `date` をアクセント色で表示する。タイトルの後に書いた段落(発表者名、イベント名など)は下端にまとめて表示される。2ページ目以降は `##` が下線付きのページタイトルとして固定表示され、本文がその下に入る。

```md
---
title: キャッシュでAPIを10倍速くした話
theme: kota
lang: ja
date: 2026/11/19
---

## キャッシュでAPIを10倍速くした話

発表者名

社内技術勉強会

<!--
今日は、遅かったAPIにキャッシュを入れた事例を紹介します。
-->

---

## 背景

- 取り組む課題
- 既存の方法と残っている問題

<!--
背景として、取り組む課題と既存の方法の問題点を説明します。
-->
```

本文で使える要素と、このテーマでの扱いは次のとおり。

| 要素 | 書き方 | 扱い |
|------|--------|------|
| 箇条書き | `-` / `1.` | 記号はアクセント色。入れ子も可 |
| 表 | GFMの表 | 見出し行の下に太い罫線。幅はページいっぱい |
| 数式 | `$x$` / `$$...$$` | KaTeX。`<div class="equation-legend">` で記号の説明を小さく添えられる |
| コード | フェンスブロック | Shikiでハイライト。24px(本文30px)で、本文と一緒に縮小される。途中で改行されない |
| 画像 | `![](images/fig.png)` | 原稿と同じディレクトリからの相対パス |
| 参考文献 | `### 参考文献` の下に1行ずつ | `論文名, 著者, 年度, 学会名` の形式 |
| 小見出し | `###` | アクセント色の見出し |

本文が1ページに収まらないときは、タイトルの大きさはそのままに本文だけが自動で縮小される。縮小率はページごとに独立で、数式・表・画像もページの内側に収まるまで縮める。はみ出さないページは縮小されない。縮小が強くかかるページは情報量が多すぎるので、ページを分けたほうが読みやすい。

Slidev組み込みのレイアウト(`two-cols`、`image-right`、`center` など)は、ページのfrontmatterで `layout:` を指定すればそのまま使える。

### 4. プレビューと出力

```bash
pnpm dev             # ブラウザでプレビュー。原稿を保存すると即反映
pnpm build           # 静的サイトを dist/ に出力
pnpm export          # PDF を出力
pnpm exec slidev export slides.md --format png   # ページごとの PNG
```

読み上げ原稿はSlidevのpresenter mode (`/presenter/`)でノートとして表示される。

## Customize

原稿と同じディレクトリの `style.css` でCSSカスタムプロパティを上書きできる。色はアクセント1色で統一しているので、まず `--kota-accent` を変える。

```css
:root {
  --kota-accent: #0959b0;   /* 見出しの下線、箇条書きの点、小見出し、進捗バー */
  --kota-ink: #172033;      /* 本文 */
  --kota-muted: #566176;    /* 表紙の補足、ページ番号 */
  --kota-rule: #7a8798;     /* 表の罫線 */
  --kota-track: #e2e8f0;    /* 進捗バーの背景 */
  --kota-cover-bg: #f4faf8; /* 表紙の背景 */
}
```

本文の既定サイズは30px、タイトルは38px。変えたい場合も `style.css` に書く。

```css
.slidev-layout { font-size: calc(32px * var(--kota-scale)); }
.slidev-layout h2 { font-size: 40px; }
```

主要なスタイルは [`styles/index.css`](./styles/index.css)、自動縮小とBudouXと進捗バーは [`slide-bottom.vue`](./slide-bottom.vue)にある。

## Development

このリポジトリ自体を開発する場合。

```bash
pnpm install
pnpm dev        # example.md をプレビュー
pnpm test       # 構成の検査
pnpm build      # example.md を dist/ に出力
pnpm export     # PDF
pnpm screenshot # PNG
```

`main` へのpushで [`example.md`](./example.md)をGitHub Pagesへデプロイする。リポジトリの **Settings → Pages → Build and deployment** でSourceを **GitHub Actions** にしておく。

## License

UDEV Gothicは [yuru7/udev-gothic](https://github.com/yuru7/udev-gothic) v2.2.0を同梱している。ライセンスは [`assets/fonts/LICENSE`](./assets/fonts/LICENSE)を参照。
