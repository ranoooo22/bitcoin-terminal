# Bitcoin-Terminal: Plan (Kontext-Prompt)

Du baust mit mir eine statische Bitcoin-Markt-Webseite für meinen eigenen Handel. Vorbild ist meine Gold-Seite **Rano** (Repo `ranoooo22/gold-news-aggregator`, GitHub Pages). Architektur, Prinzipien und Lehren von dort übernehmen wir, die Datenquellen passen wir auf Bitcoin an. Antworte mir auf Deutsch, alle Inhalte der Webseite sind auf Englisch.

## 0. Wie du arbeitest

- **Erst prüfen, dann bauen:** Teste jede Datenquelle mit echten Abfragen (Python oder curl), bevor du sie einbaust. Unten markiere ich, was schon geprüft ist und was nicht. Erfinde keine Endpunkte, Zahlen oder Quellen. Wenn etwas nicht geht, sag es und schlage die beste Alternative vor.
- **Nutzungsbedingungen respektieren:** Seiten, deren Bedingungen Scraping oder Weiterverbreitung verbieten, werden nicht gescrapt (bei Gold z. B. CME und die Shanghai Gold Exchange). Kostenpflichtige Datenanbieter (Coinglass, Glassnode, CryptoQuant, Kaiko, World Monitor) werden nicht über Umwege angezapft.
- **Secrets nie im Chat:** API-Keys kommen als GitHub-Secret ins Repo oder als Network-Secret in die Cloud-Umgebung.
- **Git:** Arbeite auf einem eigenen Branch und öffne Pull Requests nach `main` nur, wenn ich es sage.
- **Testen:** Jede sichtbare Änderung mit Playwright auf Desktop und iPhone prüfen. Nach jedem Merge die erzeugten JSON-Dateien kontrollieren.
- **Ehrlich bleiben:** Widersprich mir, wenn eine Idee schwach ist, und empfiehl die stärkste Option.

## 1. Grundprinzip

- **Rohdaten statt Interpretation:** keine KI-Signale, keine Long/Short-Empfehlungen, keine Prognosen, keine Composite-Scores, deren Gewichtung jemand erfunden hat (z. B. Fear & Greed, modellierte Liquidations-Heatmaps).
- **KI nur für News-Zusammenfassungen,** mit strengen Faktenregeln: nur, was in den Artikeln steht, Behauptungen werden zugeordnet, Staatsmedien werden markiert, nichts wird erfunden.
- **Menschliche Analysen** sind erlaubt, aber klar gekennzeichnet und werden nie von der KI zusammengefasst.
- **Jede Zahl mit Quelle und Zeitstempel.** Verzögerte oder geschätzte Daten werden als solche beschriftet.

## 2. Architektur (von Rano übernehmen)

Kein Server, kein Framework, kein Build-Schritt.

**Backend: GitHub Actions, Python 3.11**
- Ein Workflow, gestartet nur per `workflow_dispatch`. Ein externer Dienst (cron-job.org) löst ihn alle 10 Minuten über die GitHub-API aus, weil GitHubs eigener Zeitplan bei kurzen Intervallen unzuverlässig ist. Das Token dafür hat nur Actions-Rechte für dieses eine Repo.
- `concurrency` mit fester Gruppe und `cancel-in-progress: false`: höchstens ein Lauf aktiv, einer wartet.
- Ein Hauptskript (bei Rano `aggregator.py` für News, das am Ende `extras.run_all()` für Marktdaten aufruft). Jeder Datenblock schreibt seine eigene JSON-Datei. Fällt ein Block aus, laufen die anderen weiter.
- Am Ende committet der Workflow die JSON-Dateien und pusht sie.
- **Repo öffentlich halten:** Nur öffentliche Repos haben unbegrenzte Gratis-Minuten. Bei 144 Läufen à 2 Minuten am Tag würde ein privates Repo grob geschätzt 40 bis 65 $ im Monat kosten, und die Pages-Seite wäre trotzdem öffentlich.

**Frontend: Vanilla JS**
- `index.html`, `style.css`, ein Skript pro Feature in `js/`, gemeinsame Helfer und Farbschema in `util.js`.
- Charts mit Lightweight Charts 4.1.1 (fest gepinnte Version, über unpkg).
- Das Frontend liest die JSON-Dateien aus dem Repo. Live-Daten holt es direkt im Browser von den Börsen-APIs.
- Einstellungen im localStorage, jeder Zugriff in try/catch.

## 3. Lehren aus Rano: von Anfang an so bauen

**Workflow**
- `timeout-minutes: 20` auf dem Job und `python -u`. Ohne Timeout hing ein Lauf bei Rano 5 Stunden an einer Gemini-Anfrage ohne jede Log-Ausgabe.
- Push mit HTTP/1.1 (`git config --global http.version HTTP/1.1`), weil HTTP/2 zu GitHub gelegentlich mit "Error in the HTTP2 framing layer" abbricht.
- `git pull --rebase -X theirs origin main && git push`, bis zu 4 Versuche mit 15/30/45 s Pause.
- **Laut scheitern:** Klappt der Push erst beim zweiten Versuch, sind die Daten gespeichert, aber der Lauf wird trotzdem rot markiert (`::error::`). Scheitern alle 4, steht im Log "data was NOT saved". Ein Netzwerkproblem darf nie unbemerkt bleiben.

**Gemini (News-Zusammenfassungen)**
- `google-genai`, Modell `gemini-3.5-flash-lite` mit Fallback `gemini-3.5-flash`. Fehler "503 UNAVAILABLE high demand" sind häufig, deshalb Fallback-Schleife.
- Timeout pro Anfrage über `types.HttpOptions(timeout=90_000)` (Millisekunden, Standard ist kein Timeout).
- Zeitbudget pro Lauf: Nach 360 s keinen neuen Batch mehr starten, der Rest wartet auf den nächsten Lauf.
- 6 Stories pro Anfrage, höchstens 6 Anfragen pro Lauf.
- Antwort nur als JSON mit `response_schema`, Topics als Enum: `headline`, `summary`, `key_points`, `topic`, `on_topic`.
- Denk-Budget begrenzen (`ThinkingConfig`): Bei Rano bestand vermutlich etwa die Hälfte des Outputs aus Denk-Tokens, die ebenfalls bezahlt werden.
- **Regelversionen:** `summary_rules` und `relevance_rules` als Versionsnummer in der Daten-JSON. Ändern sich die Topic-Regeln, wird die Version erhöht und die Stories der letzten 12 bis 24 Stunden werden neu beurteilt, pro Version nur die betroffenen Topics.

**News-Pipeline**
- RSS-Feeds plus Google-News-Suchen. Breite Suchen auf grosse Medien beschränken, sonst kommen fast nur SEO-Seiten.
- Filter: Keyword-Liste, Regex gegen Füll- und Prognoseartikel, Publisher-Whitelist für Google News, Markierung von Staatsmedien.
- Clustering mit fastembed (`all-MiniLM-L6-v2`): Ein Artikel tritt einer Story bei, wenn die Cosinus-Ähnlichkeit zum Zentrum mindestens 0.62 ist und die Story in den letzten 12 Stunden aktualisiert wurde. Höchstens 40 Artikel pro Story, Stories werden 48 Stunden nach dem letzten Artikel gelöscht.
- Artikeltexte mit trafilatura, 2 Texte à 1'500 Zeichen pro Story. Google News und Investing.com blockieren den Abruf.
- Google News bei HTTP 429/503 einmal wiederholen.
- Topic-Regeln präzise definieren (was gehört dazu, was ist off-topic) und nach jeder Änderung an echten Stories prüfen. Off-topic-Stories sind standardmässig ausgeblendet, lassen sich aber einblenden.

**Frontend-Laden**
- Nie Dutzende Anfragen gleichzeitig. Grosse Historien schrittweise laden: zuerst das Neueste, danach ältere Seiten nach und nach.
- `busy`-Sperre gegen überlappende Abfragen, einmaliger Retry, fehlende Dateien nach 60 s erneut versuchen, beim Zurückkehren in den Tab sofort aktualisieren.
- Aktive Filter immer sichtbar machen (Button "Filters · N" und Hinweis mit "Show all"). Ein unsichtbar gespeicherter Filter führte bei Rano zu "nur 7 Artikel".

## 4. Was sich für Bitcoin ändert

**Geprüft am 24.12.2026** (aus einer Cloud-Session, nicht von einem GitHub-Runner):

| Rano (Gold) | Bitcoin-Version | Status |
| --- | --- | --- |
| Spotpreis: OKX-Index XAU-USD | OKX-Index BTC-USD, `/api/v5/market/history-index-candles?instId=BTC-USD` (1m bis 1D) | geprüft |
| Order-Zonen aus dem OANDA-Retail-Orderbuch | Echte Limit-Orderbücher. OKX `/api/v5/market/books` liefert 400 Stufen (nur etwa ±0.4 %), `/api/v5/market/books-full?sz=5000` reicht etwa ±2.5 %. Als Snapshot zeigen und beschriften: Orderbuch-Wände können gefälscht sein (Spoofing). | geprüft |
| Taker-Flow des OKX-Gold-Perps | OKX `/api/v5/rubik/stat/taker-volume?ccy=BTC&instType=CONTRACTS&period=1H` (Buy- und Sell-Volumen pro Stunde) | geprüft |
| Commitments of Traders, Gold 088691 (Managed Money) | CFTC-Bericht Traders in Financial Futures (Dataset `gpe5-46if`), CME Bitcoin `133741`, Micro Bitcoin `133742`. Gruppen: Asset Manager, Leveraged Funds, Dealer statt Managed Money. | Codes geprüft |
| (neu) | Funding Rate: OKX `/api/v5/public/funding-rate?instId=BTC-USDT-SWAP` | geprüft |
| (neu) | Open Interest: OKX `/api/v5/public/open-interest?instType=SWAP&instId=BTC-USDT-SWAP` | geprüft |
| (neu) | Long/Short-Kontenverhältnis: OKX `/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=BTC&period=1H` | geprüft |
| (neu) | Tatsächliche Liquidationen: OKX `/api/v5/public/liquidation-orders?instType=SWAP&uly=BTC-USDT&state=filled`. Liefert nur die jüngsten, also im Workflow laufend sammeln. | geprüft |

**Noch zu prüfen:**
- **Coinbase-Prämie** (Coinbase BTC-USD gegen OKX- oder Binance-BTC-USDT): das Bitcoin-Gegenstück zur Shanghai-Gold-Prämie, ein Mass für US-Nachfrage. Coinbase Exchange API und deren Bedingungen prüfen. USDT notiert nicht exakt bei 1 $, das in der Formel berücksichtigen.
- **CME-Bitcoin-Futures** für Volume Profile und Basis (bei Rano: Yahoo `GC=F`, stündlich, Kerzen um die Basis auf Spot verschoben; für Bitcoin `BTC=F`). Yahoo ist inoffiziell. CME selbst wird nicht gescrapt. CME-Wochenendlücken sind reine Rohdaten und als Linien zeigbar.
- **Spot-ETF-Flüsse:** Quelle und Nutzungsbedingungen klären, bevor etwas gebaut wird.
- **On-Chain-Grunddaten** (Gebühren, Hashrate, Mempool) z. B. über mempool.space, **Stablecoin-Umlauf** z. B. über DefiLlama: Verfügbarkeit, Limits und Bedingungen prüfen.
- **Binance und Bybit:** sperren oft US-IPs, und GitHub-Runner stehen in den USA. Im Workflow zuerst testen. Im Browser (Abruf aus der Schweiz) ist das kein Problem.

**Price Levels (bei Rano: jeder Trade des Gold-Perps, $1-Levels)**
- Das Konzept bleibt: Level-Tests (Broke/Held), Berührungen, Volumen pro Level, Footprint-Balken am Chartrand. Den Perp-Preis minuten-weise auf den Spot-Index verschieben, wie bei Gold (der Perp notiert in USDT).
- **Datenmenge:** Gemessen am 24.12.: BTC-USDT-SWAP etwa 27'800 Trades pro 10 Minuten, der Gold-Perp etwa 306, also rund 90-mal mehr (und an volatilen Tagen deutlich mehr). Jeden Trade per REST nachzuladen (100 pro Seite) ist schwer. Optionen vor dem Bau messen: gezieltes Paging mit Budget, WebSocket im Browser für die Live-Daten, Minutenkerzen mit Taker-Aufteilung.
- **Level-Breite kalibrieren,** nicht schätzen: Bei EUR/CHF haben wir die Parameter an echten Minutendaten so gewählt, dass etwa 15 Tests pro Tag entstehen. Für Bitcoin dasselbe Vorgehen (Kandidaten etwa $25, $50, $100), Startpunkt für die Schwellen ist Gold (Break $0.50, Touch $0.15, Held $2 bei $1-Levels), danach an den Daten anpassen.

**Macro-Tab**
- Übernehmen: realer 10Y-Zins und Breakevens (US Treasury), DXY, Fed Funds, US 2Y/10Y, Nasdaq 100, S&P 500, Gold. Bei Rano holt der Browser das über TradingViews öffentlichen Scanner (inoffiziell).
- Inflation-Panel (US CPI, PCE, PPI, Löhne, Kalender-Widget) kann bleiben, Fed und Zinsen bewegen Bitcoin stark.
- Shipping-Chokepoints und Ölthemen weglassen.

**News-Topics (Vorschlag, mit mir abstimmen)**
- ETFs & flows
- Regulation & policy (SEC, CFTC, Kongress, MiCA, Stablecoin-Gesetze)
- Fed & rates
- Inflation und Economic Data (nur Schlüsselvolkswirtschaften: USA, Eurozone, UK, Japan, China)
- Exchanges & security (Hacks, Insolvenzen, Ausfälle)
- Mining & network
- Stablecoins
- Corporate & institutional (Firmen mit Bitcoin-Bestand, Banken)
- Other
- **Off-topic:** Nachrichten nur zu Altcoins, Memecoins, NFTs, Kursprognosen, gesponserte Inhalte und bezahlte Pressemitteilungen. Krypto-News enthalten viel davon, Filter und Whitelist müssen strenger sein als bei Gold.
- Quellen-Kandidaten: Fachmedien wie CoinDesk, The Block, Decrypt und grosse Medien (Reuters, Bloomberg, CNBC, FT, WSJ) über Google News, dazu SEC- und Fed-Pressemitteilungen. RSS-Adressen und Qualität einzeln prüfen.

## 5. Vorgehen in Etappen

Jede Etappe: Daten prüfen, bauen, mit Playwright testen, PR, nach dem Merge die JSON-Dateien kontrollieren.

1. Repo-Gerüst, Workflow (mit allen Lehren aus Abschnitt 3), Kopfzeile mit Live-Preis, Hauptchart.
2. News-Pipeline mit Gemini, Topics, Filtern und News-Tab.
3. Derivate-Panel: Funding, Open Interest, Long/Short, Liquidationen, Taker-Flow.
4. Orderbuch-Zonen und Volume Profile.
5. Price Levels (nach Kalibrierung).
6. Macro, Inflation, COT, ETF-Flüsse (falls eine legale Quelle existiert).
7. Design und Handy-Layout (Tabs unten, Menüs als Sheet von unten).

## 6. Was ich (der Besitzer) selbst einrichte

- Öffentliches GitHub-Repo und GitHub Pages.
- GitHub-Secret `GEMINI_API_KEY`.
- cron-job.org-Job, der den Workflow alle 10 Minuten auslöst.
- In der Claude-Code-Cloud-Umgebung die Hosts freigeben, die du zum Testen brauchst (du fragst über die Freigabe-Karte, nicht im Chat).

## 7. Bewusst nicht bauen

- KI-Signale, Long/Short-Matrix mit KI-Urteil, Kursziele.
- Modellierte Liquidations-Heatmaps und Composite-Indizes ohne offene Methodik.
- Daten aus Quellen, deren Bedingungen die Nutzung oder Weiterverbreitung verbieten.
