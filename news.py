"""News pipeline: RSS feeds -> filters -> story clusters -> Gemini summaries -> data.json.

Every run:
  1. Fetch the feeds: crypto trade press (direct RSS), the Fed and the CFTC, and Google News
     searches limited to major outlets (broad searches return mostly SEO and price-forecast sites).
  2. Drop filler (price forecasts, listicles, promos) and altcoin-only headlines.
  3. Group articles about the same event into stories (sentence embeddings, cosine similarity).
  4. Have Gemini write a strictly factual summary for new or updated stories, with a topic and an
     on_topic flag (off-topic stories are hidden on the page by default, never deleted).
  5. Write data.json.
"""
import calendar
import hashlib
import html
import json
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import quote_plus

import feedparser
import numpy as np
import requests

DATA_FILE = "data.json"
DATA_VERSION = 1

RETENTION_HOURS = 48        # stories older than this (since their last article) are dropped
JOIN_WINDOW_HOURS = 12      # an article may only join a story updated within this window
SIM_THRESHOLD = 0.62        # cosine similarity to a story's centroid needed to join it
MAX_CLUSTER_SIZE = 40       # beyond this a story continues in a new one
BATCH_SIZE = 6              # stories per Gemini request
MAX_BATCHES_PER_RUN = 6
GEMINI_TIMEOUT_MS = 90_000  # per request; google-genai has no timeout by default (a hung request once blocked Rano for 5 h)
SUMMARY_BUDGET_S = 360      # no new Gemini batch after this many seconds in one run (the rest waits for the next)
# Rule versions, stored in data.json. Bump RELEVANCE_RULES when the on_topic rules change: recent
# off-topic stories get re-judged. Bump SUMMARY_RULES when the summary or topic rules change and add
# the topics the change is about to RESUMMARIZE_TOPICS: the next run rewrites only their stories of
# the last 24 h. A bump missing there rewrites all on-topic stories of the last 12 h.
RELEVANCE_RULES = 2   # 2: Fed, rates and key-economy data on topic without a crypto link; tokenization off topic
SUMMARY_RULES = 2     # 2: every sentence must carry a fact; topic tie-breaks (banks, tokenized securities)
RESUMMARIZE_TOPICS = {}
TEXT_ARTICLES_PER_STORY = 2  # article texts fetched per story being summarised
TEXT_CHARS = 1500            # characters of article text given to Gemini per article
# sites that refuse automated access to article pages (texts can't be fetched)
TEXT_BLOCKED = ("news.google.com", "coindesk.com")
ARTICLES_PER_PROMPT = 10     # first report + newest 9

GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.5-flash"]
EMBED_MODEL = "sentence-transformers/all-MiniLM-L6-v2"
HTTP_HEADERS = {"User-Agent": "Mozilla/5.0"}
BROWSER_HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                                 "(KHTML, like Gecko) Chrome/130.0 Safari/537.36"}
REQUEST_TIMEOUT = 15
GOOGLE_NEWS_GAP_S = 1.5      # pause between Google News searches (it rate-limits bursts)
RATE_LIMIT_RETRY_S = 8       # wait before the single retry after HTTP 429/503

TOPICS = [
    "Bitcoin Market", "ETFs & Flows", "Regulation & Policy", "Fed & Rates", "Inflation & Economic Data",
    "Exchanges & Security", "Mining & Network", "Stablecoins", "Corporate & Institutional", "Other",
]


def google_news(query):
    q = quote_plus(f"{query} when:1d")
    return f"https://news.google.com/rss/search?q={q}&hl=en-US&gl=US&ceid=US:en"


# Broad searches return mostly SEO sites, exchange blogs and forecast pages (tested 25 Dec 2026:
# "bitcoin" gave 42 publishers, led by TradingView, CryptoRank and BigGo). Limited to these outlets,
# the same search returned 100 of 100 results from them.
MAJOR_OUTLETS = ("(site:reuters.com OR site:bloomberg.com OR site:cnbc.com OR site:wsj.com OR site:ft.com "
                 "OR site:apnews.com OR site:axios.com OR site:barrons.com OR site:politico.com OR site:fortune.com)")

# kind: "crypto" = trade press, altcoin filter applies; "gn_crypto" = the same, and the headline must
# name a crypto subject (Google News matches search terms loosely: a search for Congress + crypto also
# returned chip export and SpaceX stories); "cftc" = keep crypto-related releases only;
# "gn_macro" = the headline must name a rates or economic-data subject (same reason);
# "all" = no topic filter (the Fed's monetary policy releases).
FEEDS = {
    "The Block": ("https://www.theblock.co/rss.xml", "crypto"),
    "Decrypt": ("https://decrypt.co/feed", "crypto"),
    "DL News": ("https://www.dlnews.com/arc/outboundfeeds/rss/", "crypto"),
    "Cointelegraph": ("https://cointelegraph.com/rss", "crypto"),
    "Federal Reserve": ("https://www.federalreserve.gov/feeds/press_monetary.xml", "all"),
    "CFTC": ("https://www.cftc.gov/RSS/RSSGP/rssgp.xml", "cftc"),
    # CoinDesk's own feed is behind a bot challenge (HTTP 429): its articles come via Google News
    "GN CoinDesk": (google_news("(bitcoin OR BTC OR crypto OR stablecoin OR ETF OR SEC OR CFTC) site:coindesk.com"), "crypto"),
    "GN Crypto": (google_news("(bitcoin OR crypto OR cryptocurrency OR stablecoin OR stablecoins) " + MAJOR_OUTLETS), "gn_crypto"),
    "GN Regulation": (google_news('(SEC OR CFTC OR Congress OR Senate OR MiCA OR OCC OR "market structure" OR "GENIUS Act" '
                                  'OR "CLARITY Act") (crypto OR bitcoin OR stablecoin) ' + MAJOR_OUTLETS), "gn_crypto"),
    "GN Fed & Rates": (google_news('("Federal Reserve" OR FOMC OR Powell OR "Treasury yields" OR "rate hike" OR "rate cut") '
                                   + MAJOR_OUTLETS), "gn_macro"),
    "GN Inflation & Data": (google_news('(CPI OR inflation OR PCE OR PPI OR "nonfarm payrolls" OR "jobs report" OR jobless '
                                        'OR GDP OR "retail sales" OR PMI OR "consumer confidence" OR wages) ' + MAJOR_OUTLETS), "gn_macro"),
}

# Only these publishers are accepted from Google News results (matched case-insensitively,
# ignoring a trailing ".com"). Direct feeds above are always accepted.
GOOGLE_NEWS_PUBLISHERS = {
    "reuters", "bloomberg", "financial times", "wsj", "the wall street journal", "cnbc", "associated press",
    "ap news", "axios", "barron's", "politico", "fortune", "coindesk",
}

# Outlets editorially controlled by a government. Shown with a label; their claims get attributed.
STATE_AFFILIATED = {
    "rt", "tass", "sputnik", "xinhua", "cgtn", "global times", "china daily", "press tv", "presstv",
    "irna", "tasnim", "tasnim news agency", "mehr news", "tehran times", "anadolu ajansı", "anadolu agency",
}

# Filler and speculation, not news: dropped from every feed.
FILLER_RE = re.compile(
    r"\b(?:price (?:prediction|forecast|analysis|outlook)s?|predictions?:|technical analysis|elliott wave"
    r"|price today|price live|stock price, news, quote|price target|should you (?:buy|sell)|to buy now"
    r"|is it too late to buy|buy signal|best (?:crypto|altcoins?|coins?|tokens?) to|top \d+ (?:crypto|altcoins?|coins?|tokens?)"
    r"|next \d+x|\d+x (?:gem|potential|returns?)|presales?|airdrops?|meme ?coins?|how to (?:buy|trade|earn)"
    r"|millionaire|get rich|could (?:rally|soar|surge|double|triple|explode|hit|reach|skyrocket)"
    r"|sponsored|press release|partner content|what happened in crypto today|morning minute"
    r"|video news|chart builder|podcast|webinar|newsletter)\b", re.IGNORECASE)
MIN_TITLE_WORDS = 4  # shorter "titles" are section pages ("- CoinDesk", "Markets"), not articles

# Headlines about other coins only. Dropped unless they also name bitcoin or a market-wide subject.
ALTCOIN_RE = re.compile(
    r"\b(?:altcoins?|ethereum|ether|eth|solana|xrp|ripple|dogecoin|doge|cardano|zcash|zec|shiba|pepe|bonk"
    r"|nfts?|hyperliquid|tron|trx|bnb|avalanche|avax|polkadot|sui|aptos|toncoin|chainlink"
    r"|litecoin|ltc|monero|xmr|starknet|strk|arbitrum|polygon|cosmos|aave|uniswap|ondo"
    r"|world liberty|wlfi|trump coin|\$trump|defi|dex|token(?:s)? (?:launch|unlock|sale))\b", re.IGNORECASE)
BTC_CORE_RE = re.compile(
    r"\b(?:bitcoin|btc|crypto market|stablecoins?|tether|usdt|usdc|circle|sec|cftc|congress|senate|regulat\w*|laws?|bills?"
    r"|bans?|tax\w*|fed|federal reserve|hack\w*|exploit\w*|stole\w*|theft|thie\w*|drain\w*|breach\w*|attack\w*"
    r"|scam\w*|fraud\w*|laundering|sanction\w*|exchanges?|banks?)\b", re.IGNORECASE)

CRYPTO_RE = re.compile(r"\b(?:crypto\w*|bitcoin|btc|digital assets?|stablecoins?|tokeni[sz]\w*|blockchain|coinbase"
                       r"|tether|circle|binance|saylor|microstrategy|miners?|etfs?|genius act|clarity act)\b", re.IGNORECASE)

MACRO_RE = re.compile(
    r"\b(?:fed|fomc|powell|federal reserve|rates?|yields?|treasur\w*|bonds?|inflation\w*|cpi|pce|ppi|prices|wages?"
    r"|jobs?|payrolls?|jobless|unemployment|labou?r|gdp|econom\w*|growth|recession|retail sales|spending|pmi"
    r"|manufacturing|consumer\w*|sentiment|housing|home sales|budget|deficit|debt|shutdown|ecb|bank of japan|boj"
    r"|bank of england|boe|pboc|central banks?|hikes?|cuts?)\b", re.IGNORECASE)


def publisher_key(name):
    return re.sub(r"\.com$", "", name.strip().lower().removeprefix("www."))


def utc_str(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")


def entry_timestamp(entry):
    parsed = entry.get("published_parsed") or entry.get("updated_parsed")
    return calendar.timegm(parsed) if parsed else None


def clean_text(raw):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", raw or ""))).strip()


def keep_article(kind, title, text):
    """Filter by feed kind. Gemini still judges relevance of everything kept here."""
    if FILLER_RE.search(text) or len(title.split()) < MIN_TITLE_WORDS:
        return False
    if kind == "cftc":
        return bool(CRYPTO_RE.search(text))
    if kind == "gn_crypto" and not CRYPTO_RE.search(title):
        return False
    if kind == "gn_macro" and not MACRO_RE.search(title):
        return False
    if kind in ("crypto", "gn_crypto") and ALTCOIN_RE.search(title) and not BTC_CORE_RE.search(title):
        return False
    return True


# ---------------------------------------------------------------- fetching

def fetch_feed(item):
    name, (url, kind) = item
    is_gn = name.startswith("GN ")
    stats = {"feed": name, "status": "ok", "items": 0, "kept": 0}
    articles = []
    try:
        res = requests.get(url, headers=HTTP_HEADERS, timeout=REQUEST_TIMEOUT)
        if res.status_code in (429, 503):  # rate limited or briefly unavailable: wait once and retry
            time.sleep(RATE_LIMIT_RETRY_S)
            res = requests.get(url, headers=HTTP_HEADERS, timeout=REQUEST_TIMEOUT)
        if res.status_code != 200:
            stats["status"] = f"HTTP {res.status_code}"
            return articles, stats
        feed = feedparser.parse(res.content)
        stats["items"] = len(feed.entries)
        now = time.time()
        cutoff = now - RETENTION_HOURS * 3600
        for e in feed.entries[:100]:
            title = clean_text(e.get("title", ""))
            link = e.get("link", "")
            if not title or not link:
                continue
            if is_gn:
                # Google News: the real publisher is in <source>; the title ends with " - Publisher"
                source = (e.get("source") or {}).get("title") or "Google News"
                if title.endswith(f" - {source}"):
                    title = title[: -len(source) - 3].strip()
                if publisher_key(source) not in GOOGLE_NEWS_PUBLISHERS:
                    continue
                desc = ""
            else:
                source = name
                desc = clean_text(e.get("summary", e.get("description", "")))[:400]
            if not keep_article(kind, title, f"{title} {desc}"):
                continue
            ts = min(entry_timestamp(e) or now, now)
            if ts < cutoff:
                continue
            articles.append({
                "title": title, "link": link, "source": source,
                "state_affiliated": publisher_key(source) in STATE_AFFILIATED,
                "ts": ts, "time_utc": utc_str(ts), "description": desc,
            })
        stats["kept"] = len(articles)
    except Exception as ex:
        stats["status"] = f"error: {type(ex).__name__}"
    return articles, stats


def fetch_sequentially(items):
    results = []
    for i, item in enumerate(items):
        if i:
            time.sleep(GOOGLE_NEWS_GAP_S)
        results.append(fetch_feed(item))
    return results


def fetch_all_feeds():
    """Publisher feeds in parallel; Google News searches one after another (it rate-limits bursts)."""
    google = [i for i in FEEDS.items() if i[0].startswith("GN ")]
    direct = [i for i in FEEDS.items() if not i[0].startswith("GN ")]
    with ThreadPoolExecutor(max_workers=len(direct) + 1) as pool:
        google_future = pool.submit(fetch_sequentially, google)
        results = list(pool.map(fetch_feed, direct)) + google_future.result()
    articles, health = [], []
    for arts, stats in results:
        articles.extend(arts)
        health.append(stats)
    for s in health:
        print(f"  feed {s['feed']:<22} {s['status']:<14} items={s['items']:<4} kept={s['kept']}")
    return articles, health


# ---------------------------------------------------------------- clustering

def norm_title(t):
    return re.sub(r"[^a-z0-9 ]", "", t.lower()).strip()


def make_cluster(article):
    cid = hashlib.sha1(article["link"].encode()).hexdigest()[:12]
    return {"id": cid, "first_ts": article["ts"], "last_ts": article["ts"],
            "articles": [article], "summary": None, "needs_summary": True}


def cluster_articles(clusters, new_articles):
    """Assign each new article to the most similar recent story, or start a new one."""
    from fastembed import TextEmbedding
    model = TextEmbedding(EMBED_MODEL, cache_dir=os.environ.get("FASTEMBED_CACHE", ".model_cache"))

    def embed(titles):
        return np.array(list(model.embed(titles))) if titles else np.zeros((0, 384))

    centroid_sum = [embed([a["title"] for a in c["articles"]]).sum(0) for c in clusters]
    new_vecs = embed([a["title"] for a in new_articles])

    for art, vec in sorted(zip(new_articles, new_vecs), key=lambda p: p[0]["ts"]):
        nt = norm_title(art["title"])
        best, best_sim = -1, -1.0
        for i, c in enumerate(clusters):
            if art["ts"] - c["last_ts"] > JOIN_WINDOW_HOURS * 3600 or len(c["articles"]) >= MAX_CLUSTER_SIZE:
                continue
            cen = centroid_sum[i]
            sim = float(cen @ vec / (np.linalg.norm(cen) * np.linalg.norm(vec) + 1e-9))
            if sim > best_sim:
                best, best_sim = i, sim
        if best >= 0 and best_sim >= SIM_THRESHOLD:
            c = clusters[best]
            if any(norm_title(a["title"]) == nt for a in c["articles"]):
                continue  # same headline syndicated twice
            c["articles"].append(art)
            c["first_ts"] = min(c["first_ts"], art["ts"])
            c["last_ts"] = max(c["last_ts"], art["ts"])
            c["needs_summary"] = True
            centroid_sum[best] = centroid_sum[best] + vec
        else:
            clusters.append(make_cluster(art))
            centroid_sum.append(vec.copy())
    return clusters


# ---------------------------------------------------------------- summaries

PROMPT = """You write summaries for a news panel on a Bitcoin market data terminal. The reader trades bitcoin
and wants facts only.

Rules:
- Report only what the articles state. No analysis, no market commentary, no predictions, no statements
  about what something means for bitcoin or other prices (never write things like "bullish", "bearish",
  "could weigh on", "signals strength", "investors fear", "sentiment improved"). Price moves, ETF flows and
  other figures are reported as numbers with their source; reasons for a move only as stated and attributed
  ("Bloomberg attributed the rise to ...").
- Attribute claims that are not independently confirmed by several outlets ("according to Reuters",
  "The Block reported"). Articles marked STATE-AFFILIATED come from government-controlled media:
  ALWAYS attribute their claims to them by name.
- If sources contradict each other, give both versions, each attributed.
- headline: neutral, max 14 words, describes the most recent development.
- summary: 2-4 sentences of pure information: the core news first, then the most important supporting
  facts from the article texts: numbers, names, dates, amounts, reasons given and consequences stated.
  Cut every filler word. Never describe the article or the publisher ("X published a report", "the article
  discusses", "reports highlight"); state the facts themselves. Do not repeat the headline's wording.
  Every sentence must contain a specific fact from the input (a number, name, date, amount or stated cause);
  delete any sentence that only adds general context (e.g. "The data follows previous releases").
  Where only headlines are available, write only what the headlines say, even if that is a single sentence.
  Never add facts that are not in the input.
- key_points: up to 6 distinct facts, newest first, each starting with "[HH:MM UTC, Source] ".
- Key economies: the United States, the euro area and its four largest members (Germany, France, Italy,
  Spain), the United Kingdom, Japan and China.
- topic: the single best category.
  "Bitcoin Market": bitcoin price moves, volatility, derivatives (futures, options, funding, liquidations,
  open interest), on-chain flows and large holders, and crypto market moves led by bitcoin.
  "ETFs & Flows": bitcoin exchange-traded products: flows, filings, approvals, launches, holdings.
  "Regulation & Policy": laws, rules, court cases, enforcement and government policy on bitcoin, crypto or
  stablecoins (SEC, CFTC, OCC, Treasury, Congress, MiCA and other jurisdictions), government bitcoin reserves,
  crypto taxes, sanctions involving crypto. Stablecoin laws and rules go here, not under Stablecoins.
  "Fed & Rates": Federal Reserve decisions, officials' statements and expectations of rate moves, US Treasury
  yields, and rate decisions of the ECB, Bank of England, Bank of Japan and People's Bank of China.
  "Inflation & Economic Data": consumer and producer prices (CPI, PCE, PPI), wages, inflation expectations,
  jobs, GDP, PMIs, retail sales, consumer confidence and other economic data of the key economies, and their
  government budgets, debt and shutdowns.
  "Exchanges & Security": crypto exchanges and custodians (outages, insolvencies, listings policy, licences,
  business news), hacks, exploits, thefts and scams. A bank or broker starting crypto trading for its
  customers is Corporate & Institutional, not this topic.
  "Mining & Network": bitcoin mining, miners, hashrate, difficulty, energy use, mining hardware, the Bitcoin
  protocol and software, fees, quantum-computing risk to Bitcoin.
  "Stablecoins": stablecoin issuers, supply, launches and business news (Tether, Circle, bank stablecoins).
  "Corporate & Institutional": companies holding or buying bitcoin (e.g. Strategy), banks, brokers, asset
  managers and payment firms entering or leaving bitcoin and crypto, earnings and deals of listed crypto companies.
  Only exchange-traded products that hold bitcoin are "ETFs & Flows"; tokenized shares or funds are not.
  "Other": everything else that is on topic.
- on_topic: true for news a bitcoin trader follows: bitcoin itself, the crypto market as a whole, and every
  story that fits one of the topics above. "Fed & Rates" and "Inflation & Economic Data" stories about the key
  economies are on topic even when the articles do not mention bitcoin or crypto (e.g. US Treasury yields
  moving, a Bank of Japan official on rate hikes, US jobless claims, Japan's budget).
  true also for major macro and market events that the articles link to bitcoin or crypto.
  true for every hack, exploit, theft, drain or scam involving crypto, of any size and on any platform
  (exchanges, wallets, DeFi protocols, bridges, other coins): topic "Exchanges & Security".
  false for: news only about other coins or tokens (altcoins such as ether, solana or XRP, their ETFs,
  memecoins, NFTs, DeFi protocols, token launches and airdrops), unless the story is mainly about regulation,
  a stablecoin, or a hack, exploit, theft or scam.
  false for: tokenization of shares, bonds, funds or other real-world assets, unless it involves bitcoin or a
  stablecoin, or is mainly about a regulator's decision on crypto.
  false for: stories mainly about gold, oil, other commodities, single stocks or stock indices, unless they
  are about a Fed or central bank decision or key-economy data.
  false for: price predictions and price targets, trading tips, sponsored content and paid press releases,
  opinion pieces, interviews and profiles without news, year-end reviews and lists, events and conferences,
  product reviews, and AI or tech news without a link to crypto.
  false for: inflation, economic data and budgets of countries outside the key economies, unless the story
  is mainly about bitcoin or crypto.

Stories:
{clusters}
"""


def summary_schema():
    from google.genai import types
    S, T = types.Schema, types.Type
    return S(type=T.ARRAY, items=S(type=T.OBJECT, properties={
        "cluster_id": S(type=T.INTEGER),
        "on_topic": S(type=T.BOOLEAN),
        "topic": S(type=T.STRING, enum=TOPICS),
        "headline": S(type=T.STRING),
        "summary": S(type=T.STRING),
        "key_points": S(type=T.ARRAY, items=S(type=T.STRING)),
    }, required=["cluster_id", "on_topic", "topic", "headline", "summary", "key_points"]))


def fetch_article_text(url):
    """Main text of an article page (first TEXT_CHARS characters), or "" if it can't be fetched."""
    if any(d in url for d in TEXT_BLOCKED):
        return ""
    try:
        import trafilatura
        res = requests.get(url, headers=BROWSER_HEADERS, timeout=12)
        if res.status_code != 200:
            return ""
        text = trafilatura.extract(res.text, include_comments=False, include_tables=False) or ""
        return re.sub(r"\s+", " ", text).strip()[:TEXT_CHARS]
    except Exception:
        return ""


def attach_article_texts(batch):
    """Texts of up to TEXT_ARTICLES_PER_STORY articles per story (newest first), fetched in parallel.
    Only used for this prompt, never stored."""
    jobs = []
    for c in batch:
        candidates = [a for a in sorted(c["articles"], key=lambda a: -a["ts"])
                      if not any(d in a["link"] for d in TEXT_BLOCKED)]
        jobs += candidates[:TEXT_ARTICLES_PER_STORY]
    if not jobs:
        return {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        texts = list(pool.map(lambda a: fetch_article_text(a["link"]), jobs))
    return {a["link"]: t for a, t in zip(jobs, texts) if t}


def format_cluster_for_prompt(idx, cluster, texts):
    arts = sorted(cluster["articles"], key=lambda a: a["ts"])
    if len(arts) > ARTICLES_PER_PROMPT:
        arts = arts[:1] + arts[-(ARTICLES_PER_PROMPT - 1):]
    lines = []
    for a in arts:
        tag = " | STATE-AFFILIATED" if a.get("state_affiliated") else ""
        desc = f" - {a['description'][:300]}" if a.get("description") else ""
        lines.append(f"  [{a['time_utc']} UTC | {a['source']}{tag}] {a['title']}{desc}")
        if texts.get(a["link"]):
            lines.append(f"    ARTICLE TEXT (excerpt): {texts[a['link']]}")
    return f"=== cluster_id {idx} ({len(cluster['articles'])} articles) ===\n" + "\n".join(lines)


def gemini_config(thinking):
    from google.genai import types
    extra = {"thinking_config": types.ThinkingConfig(thinking_level=types.ThinkingLevel.LOW)} if thinking else {}
    return types.GenerateContentConfig(response_mime_type="application/json", response_schema=summary_schema(), **extra)


class GeminiAuthError(Exception):
    pass


def summarize_batch(client, batch, usage):
    texts = attach_article_texts(batch)
    prompt = PROMPT.format(clusters="\n\n".join(format_cluster_for_prompt(i, c, texts) for i, c in enumerate(batch)))
    print(f"  batch of {len(batch)}: article text for {len(texts)} articles")
    for model in GEMINI_MODELS:
        # thinking is capped at LOW (thinking tokens are billed as output); if a model rejects the
        # setting, the same model is tried once without it
        for thinking in (True, False):
            try:
                res = client.models.generate_content(model=model, contents=prompt, config=gemini_config(thinking))
                meta = res.usage_metadata
                if meta:
                    usage["input"] += meta.prompt_token_count or 0
                    usage["output"] += meta.candidates_token_count or 0
                    usage["thinking"] += meta.thoughts_token_count or 0
                usage["model"] = model
                out = {}
                for it in json.loads(res.text):
                    cid = it.get("cluster_id")
                    if isinstance(cid, int) and 0 <= cid < len(batch) and cid not in out:
                        out[cid] = {k: it.get(k) for k in ("on_topic", "topic", "headline", "summary", "key_points")}
                return out
            except Exception as ex:
                msg = str(ex)
                print(f"  Gemini {model} ({'thinking low' if thinking else 'no thinking config'}) failed: {msg[:200]}")
                if "UNAUTHENTICATED" in msg or "PERMISSION_DENIED" in msg or "API key" in msg:
                    raise GeminiAuthError(msg[:200]) from ex  # the key is wrong: no other model or batch can work
                if not (thinking and ("INVALID_ARGUMENT" in msg or "thinking" in msg.lower())):
                    break  # not a problem with the thinking setting: go to the next model
    return {}


def summarize_pending(clusters):
    pending = sorted((c for c in clusters if c["needs_summary"]), key=lambda c: -c["last_ts"])
    api_key = (os.environ.get("GEMINI_API_KEY") or "").strip()  # a pasted secret may carry a stray space or newline
    if not api_key:
        print("GEMINI_API_KEY missing: summaries skipped")
        return {"written": 0, "queued": len(pending), "note": "GEMINI_API_KEY missing"}
    from google import genai
    from google.genai import types
    client = genai.Client(api_key=api_key, http_options=types.HttpOptions(timeout=GEMINI_TIMEOUT_MS))
    started = time.time()
    usage = {"input": 0, "output": 0, "thinking": 0, "model": None}
    for b in range(min(MAX_BATCHES_PER_RUN, -(-len(pending) // BATCH_SIZE))):
        if time.time() - started > SUMMARY_BUDGET_S:
            print(f"Summaries: time budget of {SUMMARY_BUDGET_S} s used up, the rest waits for the next run")
            break
        batch = pending[b * BATCH_SIZE:(b + 1) * BATCH_SIZE]
        try:
            results = summarize_batch(client, batch, usage)
        except GeminiAuthError as ex:
            print(f"Summaries stopped: Gemini rejected the API key ({ex})")
            return {"written": 0, "queued": len(pending), "note": "Gemini rejected GEMINI_API_KEY (check the repository secret)"}
        for i, c in enumerate(batch):
            if i in results:
                c["summary"] = results[i]
                c["summary"]["n_articles"] = len(c["articles"])
                c["needs_summary"] = False
    left = sum(c["needs_summary"] for c in clusters)
    written = len(pending) - left
    print(f"Summaries: {written} written, {left} queued for the next run; tokens in={usage['input']} "
          f"out={usage['output']} thinking={usage['thinking']} ({usage['model']})")
    return {"written": written, "queued": left, "tokens": usage}


# ---------------------------------------------------------------- main

def load_clusters():
    """Stories from data.json, flagged for a rewrite where the rule versions changed."""
    try:
        with open(DATA_FILE, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return []
    if not isinstance(data, dict) or data.get("version") != DATA_VERSION:
        return []  # other format: start fresh
    clusters = data["clusters"]
    old_rules = data.get("summary_rules", SUMMARY_RULES)
    if old_rules < SUMMARY_RULES:
        bumps = range(old_rules + 1, SUMMARY_RULES + 1)
        topics = (set().union(*(RESUMMARIZE_TOPICS[v] for v in bumps))
                  if all(v in RESUMMARIZE_TOPICS for v in bumps) else None)
        cutoff = time.time() - (24 if topics else 12) * 3600
        for c in clusters:
            s = c.get("summary") or {}
            if s.get("on_topic") and c["last_ts"] >= cutoff and (topics is None or s.get("topic") in topics):
                c["needs_summary"] = True
        print(f"Summary rules {old_rules} -> {SUMMARY_RULES}: rewriting {sum(c['needs_summary'] for c in clusters)} "
              f"stories ({', '.join(sorted(topics)) if topics else 'all topics'})")
    if data.get("relevance_rules", RELEVANCE_RULES) < RELEVANCE_RULES:
        cutoff = time.time() - 24 * 3600
        for c in clusters:
            if (c.get("summary") or {}).get("on_topic") is False and c["last_ts"] >= cutoff:
                c["needs_summary"] = True
    return clusters


def update_news():
    now = time.time()
    clusters = [c for c in load_clusters() if now - c["last_ts"] <= RETENTION_HOURS * 3600]
    # filler rules that changed since the stories were stored apply to them too
    for c in clusters:
        c["articles"] = [a for a in c["articles"]
                         if not FILLER_RE.search(f"{a['title']} {a.get('description', '')}")
                         and len(a["title"].split()) >= MIN_TITLE_WORDS]
    clusters = [c for c in clusters if c["articles"]]
    known_links = {a["link"] for c in clusters for a in c["articles"]}

    print("Fetching feeds...")
    fetched, health = fetch_all_feeds()
    new_articles, seen = [], set()
    for a in fetched:
        if a["link"] not in known_links and a["link"] not in seen:
            seen.add(a["link"])
            new_articles.append(a)
    print(f"{len(new_articles)} new articles")
    if new_articles:
        clusters = cluster_articles(clusters, new_articles)
    result = summarize_pending(clusters)

    clusters.sort(key=lambda c: -c["last_ts"])
    with open(DATA_FILE, "w", encoding="utf-8") as f:
        json.dump({"version": DATA_VERSION, "relevance_rules": RELEVANCE_RULES, "summary_rules": SUMMARY_RULES,
                   "generated_utc": utc_str(now), "topics": TOPICS, "feeds": health, "clusters": clusters},
                  f, ensure_ascii=False, separators=(",", ":"))
    failed_feeds = [s["feed"] for s in health if s["status"] != "ok"]
    info = f"{len(new_articles)} new articles, {len(clusters)} stories, {result['written']} summaries written, {result['queued']} queued"
    if failed_feeds:
        info += f"; feeds failing: {', '.join(failed_feeds)}"
    # data.json is saved either way; a run that could not write any pending summary is marked failed
    if result.get("note"):
        raise RuntimeError(f"{result['note']} ({info})")
    if result["queued"] and not result["written"]:
        raise RuntimeError(f"Gemini wrote no summary this run ({info})")
    return info
