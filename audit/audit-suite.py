#!/usr/bin/env python3
"""
FriRSS semantic ranking audit suite — OFFLINE evaluation only.

Read-only with respect to FriRSS/FreshRSS production: no article state changes,
no production ranking changes, no configuration changes.

Reuses the established helper `chronological-unread-test.py` DIRECTLY for vote
normalization (load_votes/clean/label), URL canonicalization (canon), date
parsing (parse_date), batched embeddings + SQLite cache (get_embeddings,
ollama_embed), and FreshRSS unread retrieval (freshrss_unread).

Contenders (exact list from the audit brief):
  1. Current kNN-15
  2. Balanced margin k=5 / k=10 / k=15
  3. L2 logistic regression, balanced class weights (C tuned on training only)
  4. Soft balanced margin (documented log-mean-exp aggregation)
  5. Feed-background contrast (positive-centroid sim minus unread-pool-centroid sim)
Plus a smoothed feed-only baseline (training labels only) evaluated on the holdout
and included as an extra ranking column, but not treated as a contender.

The earlier hybrids (15/30/50% positive-centroid blends) are intentionally not
carried forward; the audit report notes this and why.

Outputs (all under BASE=/work mounted on /tmp/frirss-semantic-eval):
  audit-report.md, model-metrics.json, candidate-rankings.csv,
  bootstrap-stability.csv, downvote-sensitivity.csv, blind-labeling.csv,
  answer-key.json (separate), + separate scoring script eval-blind-labeling-score.py

AUDIT_SMOKE=1 runs a fast smoke pass (same code paths, small caps).
"""
import os, sys, json, time, math, csv, random, hashlib, sqlite3, importlib.util, re
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path
import numpy as np

SMOKE = os.environ.get("AUDIT_SMOKE", "0") == "1"
BASE = os.environ.get("AUDIT_BASE", "/work")
SEED = 42
random.seed(SEED)
np.random.seed(SEED)

# --- Configure helper environment BEFORE importing the helper -----------------
os.environ["VOTES_FILE"] = os.environ.get("VOTES_FILE", "/data/votes.json")
os.environ["EMBED_CACHE"] = BASE + "/vectors.sqlite"
os.environ["UNREAD_LIMIT"] = os.environ.get("UNREAD_LIMIT", "1500")

OUT = {
    "report":   BASE + "/audit-report.md",
    "metrics":  BASE + "/model-metrics.json",
    "rankings": BASE + "/candidate-rankings.csv",
    "bootstrap": BASE + "/bootstrap-stability.csv",
    "sensitivity": BASE + "/downvote-sensitivity.csv",
    "blind":    BASE + "/blind-labeling.csv",
    "answer_key": BASE + "/answer-key.json",
    "score_script": BASE + "/eval-blind-labeling-score.py",
}

METHOD_NAMES = [
    "Current kNN-15",
    "Balanced margin k=5",
    "Balanced margin k=10",
    "Balanced margin k=15",
    "Balanced weighted margin k=15",
    "L2 logistic regression (balanced)",
    "Soft balanced margin (log-sum-exp)",
    "Feed-background contrast",
]
BASELINE_NAME = "Feed-only baseline (source prior)"

def log(*a):
    print(*a, flush=True)

def fmt_ts(ts):
    if ts is None:
        return "(no date)"
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")

def redact_url(url):
    """Drop query string and fragment for reports/CSVs (query may hold tokens)."""
    try:
        import urllib.parse as up
        p = up.urlsplit(str(url or "").strip())
        return up.urlunsplit((p.scheme or "https", p.netloc, p.path, "", ""))
    except Exception:
        return "(unparseable url)"

def slugify(name):
    return re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")

# --- Load the established helper ---------------------------------------------
_spec = importlib.util.spec_from_file_location("frirss_helper", BASE + "/chronological-unread-test.py")
H = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(H)

stage_times = {}
def stage_done(name, t0):
    stage_times[name] = stage_times.get(name, 0.0) + (time.time() - t0)
    log(f"--- STAGE {name} done in {stage_times[name]:.1f}s")

# ============================================================ numpy helpers --
def renorm_rows(M):
    z = np.linalg.norm(M, axis=1, keepdims=True)
    z[z == 0] = 1.0
    return M / z

def centroid(X):
    c = X.mean(axis=0)
    z = np.linalg.norm(c)
    return c / z if z else c

def auc(y, s):
    y = np.asarray(y); s = np.asarray(s, dtype=np.float64)
    pos = s[y == 1]; neg = s[y == -1]
    if len(pos) == 0 or len(neg) == 0: return float("nan")
    wins = int((pos[:, None] > neg[None, :]).sum())
    ties = int((pos[:, None] == neg[None, :]).sum())
    return (wins + 0.5 * ties) / (len(pos) * len(neg))

def avg_precision(y, s):
    y = np.asarray(y); s = np.asarray(s, dtype=np.float64)
    npos = int((y == 1).sum())
    if npos == 0: return float("nan")
    order = np.argsort(-s, kind="stable")
    r = (y[order] == 1)
    cum = np.cumsum(r)
    prec = cum / np.arange(1, len(y) + 1)
    return float(prec[r].sum() / npos)

def precision_at(y, s, k):
    y = np.asarray(y); s = np.asarray(s, dtype=np.float64)
    order = np.argsort(-s, kind="stable")[:min(k, len(y))]
    return float((y[order] == 1).mean())

def tie_stats(scores):
    s = np.round(np.asarray(scores, dtype=np.float64), 9)
    cnt = Counter(s.tolist())
    groups = [c for c in cnt.values() if c >= 2]
    return {"n_scores": int(len(s)), "n_unique": int(len(cnt)),
            "n_tie_groups": int(len(groups)),
            "largest_tie_group": int(max(groups) if groups else 0),
            "n_items_in_ties": int(sum(groups))}

def ranks_of(scores):
    order = np.lexsort((np.arange(len(scores)), -np.asarray(scores)))
    r = np.empty(len(scores), dtype=int)
    r[order] = np.arange(1, len(scores) + 1)
    return r, order

# ============================================================ method library -
class MissingClass(Exception):
    pass

def score_knn15(S, yref):
    k = min(15, S.shape[1])
    idx = np.argsort(-S, axis=1, kind="stable")[:, :k]
    s = np.take_along_axis(S, idx, axis=1)
    w = np.maximum(0.001, s + 1.0)
    return (w * yref[idx]).sum(axis=1) / w.sum(axis=1)

def _margin(S, yref, k, weighted=False):
    P = S[:, yref == 1]; N = S[:, yref == -1]
    if P.shape[1] == 0 or N.shape[1] == 0: raise MissingClass("reference lacks one class")
    kp = min(k, P.shape[1]); kn = min(k, N.shape[1])
    Pd = np.sort(P, axis=1)[:, -kp:]
    Nd = np.sort(N, axis=1)[:, -kn:]
    if not weighted:
        return Pd.mean(axis=1) - Nd.mean(axis=1)
    wp = np.maximum(0.001, Pd + 1.0); wn = np.maximum(0.001, Nd + 1.0)
    return (wp * Pd).sum(axis=1) / wp.sum(axis=1) - (wn * Nd).sum(axis=1) / wn.sum(axis=1)

def score_soft_margin(S, yref, tau=0.05):
    """tau * (logmeanexp(sims-to-positives/tau) - logmeanexp(sims-to-negatives/tau)).
    logmeanexp over each class's full reference set; tau=0.05 concentrates near the
    most-similar neighbours while remaining smooth (documented in the report)."""
    P = S[:, yref == 1]; N = S[:, yref == -1]
    if P.shape[1] == 0 or N.shape[1] == 0: raise MissingClass("reference lacks one class")
    def lme(Z):
        z = Z / tau
        mx = z.max(axis=1, keepdims=True)
        return tau * (mx[:, 0] + np.log(np.exp(z - mx).mean(axis=1) + 1e-300))
    return lme(P) - lme(N)

def score_lr(Xpool, Xref, yref, C):
    from sklearn.linear_model import LogisticRegression
    m = LogisticRegression(penalty="l2", C=C, class_weight="balanced",
                           solver="liblinear", max_iter=10000, random_state=SEED)
    m.fit(Xref, (yref == 1).astype(int))
    return m.decision_function(Xpool)

def score_bg_contrast(Xpool, Xref, yref, bg_centroid):
    P = Xref[yref == 1]
    if P.shape[0] == 0: raise MissingClass("no positives")
    return Xpool @ centroid(P) - Xpool @ bg_centroid

def run_methods(S_pool, Xpool, Xref, yref, ctx):
    out = {}
    out["Current kNN-15"] = score_knn15(S_pool, yref)
    for k in (5, 10, 15):
        try:
            out[f"Balanced margin k={k}"] = _margin(S_pool, yref, k)
        except MissingClass:
            out[f"Balanced margin k={k}"] = np.full(S_pool.shape[0], np.nan)
    try:
        out["Balanced weighted margin k=15"] = _margin(S_pool, yref, 15, weighted=True)
    except MissingClass:
        out["Balanced weighted margin k=15"] = np.full(S_pool.shape[0], np.nan)
    out["L2 logistic regression (balanced)"] = score_lr(Xpool, Xref, yref, ctx["C"])
    try:
        out["Soft balanced margin (log-sum-exp)"] = score_soft_margin(S_pool, yref)
    except MissingClass:
        out["Soft balanced margin (log-sum-exp)"] = np.full(S_pool.shape[0], np.nan)
    try:
        out["Feed-background contrast"] = score_bg_contrast(Xpool, Xref, yref, ctx["bg_centroid"])
    except MissingClass:
        out["Feed-background contrast"] = np.full(S_pool.shape[0], np.nan)
    return out

def score_source_baseline(pool_sources, train_records, alpha):
    """Feed-only baseline: P(like|source) smoothed toward the training like-rate pi."""
    n_up = sum(v["y"] == 1 for v in train_records)
    n_tot = max(1, len(train_records))
    pi = n_up / n_tot
    cnt = defaultdict(Counter)
    for v in train_records:
        cnt[(v.get("source") or "").strip() or "(source unknown)"][v["y"]] += 1
    scores = []
    for s in pool_sources:
        c = cnt[s]
        u, n = c[1], c[1] + c[-1]
        scores.append((u + alpha * pi) / (n + alpha))
    return np.array(scores)

# ============================================================ stage 1: data ==
def reconcile_data():
    t0 = time.time()
    raw = json.loads(Path(os.environ["VOTES_FILE"]).read_text(encoding="utf-8"))
    rows = raw if isinstance(raw, list) else next(
        (raw[k] for k in ("votes", "articles", "data", "items") if isinstance(raw.get(k), list)), [])
    if len(rows) != len(raw):
        log(f"[recon] NOTE: export is {type(raw).__name__}; using key '{next((k for k in ('votes','articles','data','items') if isinstance(raw.get(k), list)), '?')}' ({len(rows)} records)")
    raw_n = len(rows)
    log(f"[recon] Raw vote records: {raw_n}")

    votes, hv_n, ignored, conflicts = H.load_votes(os.environ["VOTES_FILE"])
    kept_by_id = {v["id"]: v for v in votes}
    n_up = sum(v["y"] == 1 for v in votes); n_down = sum(v["y"] == -1 for v in votes)
    log(f"[recon] Helper load_votes -> usable={len(votes)} raw={hv_n} ignored={ignored} conflicts={conflicts}")
    log(f"[recon] Usable labels: up={n_up} down={n_down}")

    vote_vals = Counter(str(r.get("vote")) if isinstance(r, dict) else "<non-dict>" for r in rows)
    missing_title = empty_summary = bad_date = 0
    for r in rows:
        if not isinstance(r, dict): continue
        if not H.clean(r.get("title")): missing_title += 1
        if not H.clean(r.get("summary")) and not H.clean(r.get("content")): empty_summary += 1
        if H.parse_date(r.get("updatedAt") or r.get("createdAt")) is None: bad_date += 1
    log(f"[recon] Raw: missing title={missing_title}; empty summary+content={empty_summary}; unparseable/absent timestamps={bad_date}")
    log(f"[recon] Raw vote value distribution: {dict(vote_vals)}")

    # Reconstruct the helper's grouping with the helper's own functions in order
    # to explain exactly which raw records were dropped by dedup.
    groups = defaultdict(list)
    for i, r in enumerate(rows):
        if not isinstance(r, dict): continue
        y = H.label(r.get("vote", r.get("label", r.get("rating"))))
        title = H.clean(r.get("title"))
        url = H.canon(r.get("url", r.get("link")))
        ident = url or hashlib.sha256((title.lower() + "|" + H.clean(r.get("source"))).encode()).hexdigest()
        d = H.parse_date(r.get("updatedAt") or r.get("createdAt"))
        groups[ident].append({"raw_index": i, "y": y, "title": title, "url": url,
                              "source": H.clean(r.get("source")), "date": d})
    kept_keys = set(kept_by_id.keys())
    survivors = {v["id"]: v for v in votes}

    excluded = []
    n_dup_idents = 0
    n_conflict_idents = 0
    for ident, recs in groups.items():
        labels = {r["y"] for r in recs}
        is_dup = len(recs) > 1
        is_conflict = len(labels) > 1
        if is_dup: n_dup_idents += 1
        if is_conflict: n_conflict_idents += 1
        kept = survivors.get(ident)
        if ident not in kept_keys or kept is None:
            reason = ("whole group dropped: conflicting labels" if is_conflict
                      else "unusable records (unparseable label or empty title)")
            for r in recs:
                excluded.append({**r, "reason": reason, "kept_title": None, "kept_date": None})
            continue
        if is_dup or is_conflict:
            # Which raw record was kept? load_votes keeps max(vals, key=date-or-0).
            kept_title, kept_date, kept_y = kept["title"], kept["date"], kept["y"]
            matched = [r for r in recs
                       if r["title"] == kept_title and r["y"] == kept_y
                       and ((r["date"] is None and kept_date is None)
                            or (r["date"] is not None and kept_date is not None
                                and abs((r["date"] or 0) - (kept_date or 0)) < 1))]
            if not matched:
                matched = [r for r in recs if r["title"] == kept_title and r["y"] == kept_y]
            dropset = [r for r in recs if r not in matched]
            if len(labels) > 1:
                reason = ("replaced by a newer record with the same canonical URL "
                          "(kept record carries the surviving label)")
            else:
                reason = ("duplicate canonical URL; older occurrence superseded "
                          "(helper keeps the newest record)")
            for r in dropset:
                excluded.append({**r, "reason": reason,
                                 "kept_title": kept_title, "kept_date": kept_date})
    excluded.sort(key=lambda e: e["raw_index"])
    log(f"[recon] Groups: {len(groups)}; dup idents={n_dup_idents}; conflicting-label idents={n_conflict_idents}; "
        f"excluded raw records={len(excluded)}")
    ups_excl = [e for e in excluded if e["y"] == 1]
    log(f"[recon] Excluded upvotes: {len(ups_excl)}")
    check = raw_n - len(excluded)
    ok = (check == len(votes))
    log(f"[recon] raw {raw_n} - excluded {len(excluded)} = {check} (helper usable {len(votes)}) -> {'MATCH' if ok else 'MISMATCH'}")

    # Established chronological split: exact same code path as prior scripts.
    dated = sorted((v for v in votes if v["date"] is not None), key=lambda r: r["date"])
    cut = int(len(dated) * 0.8)
    train, test = dated[:cut], dated[cut:]
    train_ids = {v["id"] for v in train}
    n_test_up = sum(r["y"] == 1 for r in test); n_test_down = sum(r["y"] == -1 for r in test)
    log(f"[recon] Chronological split: train={len(train)} test={len(test)} "
        f"(test up={n_test_up} down={n_test_down}); train cutoff {fmt_ts(train[-1]['date'])}; "
        f"test starts {fmt_ts(test[0]['date'])}")

    downvotes = sorted([v for v in votes if v["y"] == -1], key=lambda v: (v["date"] or 0))
    log(f"[recon] Downvotes: {len(downvotes)} (full listing goes to the report)")

    return {
        "raw_count": raw_n, "vote_values": dict(vote_vals),
        "usable": len(votes), "up": n_up, "down": n_down,
        "ignored": ignored, "conflicts": conflicts,
        "missing_title": missing_title, "empty_summary": empty_summary, "bad_date": bad_date,
        "dup_idents": n_dup_idents, "conflict_idents": n_conflict_idents,
        "excluded": excluded, "recon_match": bool(ok),
        "train": train, "test": test, "test_up": n_test_up, "test_down": n_test_down,
        "train_cutoff": train[-1]["date"], "test_start": test[0]["date"],
        "downvotes": downvotes, "train_ids": train_ids,
    }

# ============================================================ embeddings =====
EMBED_FAILURES = []
def key_for_text(text):
    t = text[:5000]
    return hashlib.sha256((H.MODEL + "\0summary\0" + t).encode()).hexdigest()

def lookup_vec(text, cache_rows, expected_dim=None):
    if not str(text).strip(): return None
    key = key_for_text(text[:5000])
    row = cache_rows.get(key)
    if row is None: return None
    try:
        v = np.asarray(json.loads(row), dtype=np.float64)
        if expected_dim is not None and len(v) != expected_dim: return None
        z = math.sqrt(float((v * v).sum()))
        return v / z if z else v
    except Exception:
        return None

def ensure_vectors(texts, db, what, expected_dim=None):
    """Cache-first; batch all missing through helper.get_embeddings (batch=4,
    commits per batch, prints its own per-batch progress). Retry tiny batches
    individually only to isolate real failures."""
    global EMBED_FAILURES
    t0 = time.time()
    cache_rows = dict(db.execute("SELECT k, v FROM vec"))
    missing_pos = [i for i, t in enumerate(texts) if lookup_vec(t, cache_rows, expected_dim) is None]
    log(f"[embed:{what}] n={len(texts)} cached={len(texts) - len(missing_pos)} missing={len(missing_pos)}")
    if missing_pos:
        missing_texts = [texts[i] for i in missing_pos]
        try:
            log(f"[embed:{what}] sending {len(missing_texts)} texts to helper.get_embeddings "
                "(batch=4; helper prints its own progress below)...")
            H.get_embeddings(missing_texts, db, "summary")
        except Exception as e:
            log(f"[embed:{what}] helper batch embedding raised: {type(e).__name__}: {e}; "
                "isolating failures with individual calls...")
        cache_rows = dict(db.execute("SELECT k, v FROM vec"))
        still = [i for i in missing_pos if lookup_vec(texts[i], cache_rows, expected_dim) is None]
        for n_done, i in enumerate(list(still), 1):
            try:
                vecs = H.ollama_embed([texts[i][:5000]])
                if len(vecs) == 1 and len(vecs[0]) == (expected_dim or len(vecs[0])):
                    db.execute("INSERT OR REPLACE INTO vec VALUES (?,?)",
                               (key_for_text(texts[i]), json.dumps(vecs[0], separators=(",", ":"))))
                    db.commit()
            except Exception as e:
                EMBED_FAILURES.append({"what": what, "text_head": texts[i][:90],
                                       "error": f"{type(e).__name__}: {e}"})
            if n_done % 25 == 0 or n_done == len(still):
                log(f"[embed:{what}] individual retry progress {n_done}/{len(still)}")
        cache_rows = dict(db.execute("SELECT k, v FROM vec"))
        final_missing = [i for i in range(len(texts)) if lookup_vec(texts[i], cache_rows, expected_dim) is None]
        log(f"[embed:{what}] done; still missing after retries: {len(final_missing)}; "
            f"failures recorded: {len(EMBED_FAILURES)}")
    vecs = [lookup_vec(t, cache_rows, expected_dim) for t in texts]
    return vecs, time.time() - t0

# ============================================================ topics =========
def topic_of(title, summary=""):
    t = (str(title or "") + " " + str(summary or "")).lower()
    groups = [
        ("AI / LLM", r"\bai\b|artificial intelligence|generative ai|large language model|\bllms?\b|"
                     r"openai|anthropic|deepmind|gemini|chatgpt|\bgpt\b|copilot|machine learning|"
                     r"neural network|deep learning|agentic|hugging face|\bnvidia\b"),
        ("Cybersecurity", r"security|cyber|hack|vulnerab|malware|ransomware|exploit|phishing|bootkit|breach|\battack\b"),
        ("Politics / geopolitics", r"election|trump|europe|ukraine|russia|china|iran|israel|government|"
                                   r"minister|parliament|president|\bwar\b|nato|democra"),
        ("Business / economy", r"market|econom|business|compan(y|ies)|startup|revenue|jobs|inflation|\bbank\b|"
                               r"invest|trade|industry|financ"),
        ("Science / health", r"scientist|research|study|health|medical|biolog|physic|space|climate|\benergy\b|antimatter"),
        ("Software / infrastructure", r"software|programming|linux|github|developer|database|server|cloud|computer|"
                                      r"python|javascript|\bphp\b|\brust\b|kernel|homelab|\bdocker\b"),
    ]
    for name, pat in groups:
        if re.search(pat, t): return name
    return "Other / uncategorized"

def topic_stats(recs):
    c = Counter(topic_of(r.get("title"), r.get("summary", "")) for r in recs)
    n = max(1, len(recs))
    return {"n": len(recs), "topics": {k: int(v) for k, v in c.items()},
            "AI_count": int(c.get("AI / LLM", 0)), "AI_share": c.get("AI / LLM", 0) / n}

def source_stats(recs):
    c = Counter((r.get("source") or "").strip() or "(source unknown)" for r in recs)
    return {"n": len(recs), "distinct": len(c),
            "top": [[s, int(n)] for s, n in c.most_common(8)]}

# ============================================================ main ===========
def main():
    run_start = time.time()
    # (placeholder removed; candidates assigned directly below)

    try:
        with urllib.request.urlopen(H.OLLAMA.rstrip("/") + "/api/tags", timeout=10) as r:
            names = [m.get("name") for m in json.loads(r.read()).get("models", [])]
        log(f"[ollama] reachable; models: {names}")
    except Exception as e:
        log(f"[ollama] WARNING: not reachable: {type(e).__name__}: {e}")

    db = H.cache_open()
    try:
        db.execute("PRAGMA journal_mode=WAL")
    except Exception:
        pass
    pre_rows = db.execute("SELECT count(*) FROM vec").fetchone()[0]
    log(f"[cache] existing cache rows: {pre_rows}")

    # ---------------- Stage 1 ---------------------------------------------
    t0 = time.time()
    D = reconcile_data()
    stage_done("1-data-reconciliation", t0)

    allvotes = list(D["train"]) + list(D["test"])
    if len(allvotes) < 30 or not any(v["y"] == 1 for v in allvotes) or not any(v["y"] == -1 for v in allvotes):
        raise RuntimeError("usable voted corpus too small / missing a vote class")
    vote_ids = [v["id"] for v in allvotes]
    vote_sources = [(v.get("source") or "").strip() or "(source unknown)" for v in allvotes]

    # ---------------- Stage 2 ---------------------------------------------
    t0 = time.time()
    probe_cache = dict(db.execute("SELECT k,v FROM vec"))
    probe = lookup_vec(vote_ids and (allvotes[0]["title"] + "\n" + allvotes[0]["summary"]), probe_cache)
    if probe is None:
        txt0 = allvotes[0]["title"] + "\n" + allvotes[0]["summary"]
        vs, _ = ensure_vectors([txt0], db, "dimension-probe")
        probe = vs[0]
    DIM = len(probe)
    log(f"[embed] embedding dimension: {DIM}")
    if DIM != 1024:
        log(f"[embed] WARNING: expected 1024 dims, got {DIM}; continuing but metrics may be off")

    vote_texts = [v["title"] + "\n" + v["summary"] for v in allvotes]
    vote_vecs, t_vote_emb = ensure_vectors(vote_texts, db, "votes")
    n_missing_votes = sum(1 for v in vote_vecs if v is None)
    if n_missing_votes:
        raise RuntimeError(f"{n_missing_votes} vote embeddings could not be produced")
    X_all = renorm_rows(np.vstack(vote_vecs))
    y_all = np.array([v["y"] for v in allvotes], dtype=int)
    n_train = len(D["train"])
    X_train, y_train = X_all[:n_train], y_all[:n_train]
    X_test, y_test = X_all[n_train:], y_all[n_train:]
    log(f"[data] matrices: train={X_train.shape} test={X_test.shape}")

    # unread candidates
    unread_error = None
    candidates = []
    try:
        log("[unread] fetching FreshRSS unread items via helper.freshrss_unread ...")
        unread = H.freshrss_unread()
        log(f"[unread] fetched {len(unread)} unread items")
        voted_ids = set(vote_ids)
        cand = [r for r in unread if r["id"] not in voted_ids]
        seen = set(); dedup = []
        for r in cand:
            if r["id"] in seen: continue
            seen.add(r["id"]); dedup.append(r)
        candidates = sorted(dedup, key=lambda r: r["id"])   # deterministic order
        log(f"[unread] unvoted candidates: {len(candidates)} (URL-sorted deterministic order)")
    except Exception as e:
        unread_error = f"{type(e).__name__}: {e}"
        log(f"[unread] WARNING: fetch failed: {unread_error} — offline deliverables still produced")

    # In smoke mode, if most candidate vectors are not yet cached, swap in a
    # synthetic candidate pool built from cached vote texts so every downstream
    # stage (ranking, bootstrap, LOO, blind pack, report) is exercised in minutes.
    if SMOKE and allvotes:
        probe_cache = dict(db.execute("SELECT k,v FROM vec"))
        probe_missing = 0
        for r in candidates:
            if lookup_vec(r["title"] + "\n" + r["summary"], probe_cache, DIM) is None:
                probe_missing += 1
        if candidates and probe_missing > 5 or not candidates:
            candidates = [{**v, "id": "smoke-" + v["id"]} for v in allvotes[:80]]
            log(f"[smoke] candidate pool unavailable/uncached — using {len(candidates)} synthetic "
                "candidates derived from cached vote texts (embedding skipped)")
    else:
        probe_missing = 0

    t_cand_emb = 0.0
    if candidates:
        cand_texts = [r["title"] + "\n" + r["summary"] for r in candidates]
        cand_vecs_full, t_cand_emb = ensure_vectors(cand_texts, db, "candidates", expected_dim=DIM)
        keep = [i for i, v in enumerate(cand_vecs_full) if v is not None]
        if len(keep) < len(candidates):
            log(f"[unread] dropping {len(candidates) - len(keep)} candidates without embeddings")
            candidates = [candidates[i] for i in keep]
            cand_vecs_full = [cand_vecs_full[i] for i in keep]
        X_cand = renorm_rows(np.vstack(cand_vecs_full))
        cand_ids = [r["id"] for r in candidates]
        cand_titles = [r["title"] for r in candidates]
        cand_sources = [(r.get("source") or "").strip() or "(source unknown)" for r in candidates]
        cand_urls = [r.get("url") or "" for r in candidates]
        log(f"[unread] candidate matrix: {X_cand.shape}")
    else:
        X_cand = np.zeros((0, DIM if DIM else 1))
        cand_ids, cand_titles, cand_sources, cand_urls = [], [], [], []
    n_cand = len(candidates)
    stage_done("2-embeddings-and-unread", t0)

    # ---------------- Stage 3: similarity & leakage ------------------------
    t0 = time.time()
    S_te_tr = X_test @ X_train.T
    nn_idx = S_te_tr.argmax(axis=1)
    max_sim = S_te_tr.max(axis=1)
    train_test_links = np.where(S_te_tr >= 0.85)
    leak_rows = []
    for i in range(len(y_test)):
        j = int(nn_idx[i])
        leak_rows.append({
            "test_id": vote_ids[n_train + i],
            "test_title": allvotes[n_train + i]["title"],
            "test_source": allvotes[n_train + i]["source"],
            "test_date": allvotes[n_train + i]["date"],
            "test_label": int(y_test[i]),
            "nn_sim": float(max_sim[i]),
            "nn_label": int(y_train[j]),
            "nn_title": D["train"][j]["title"],
            "nn_source": D["train"][j]["source"],
            "nn_date": D["train"][j]["date"],
            "flag_95": bool(max_sim[i] >= 0.95), "flag_90": bool(max_sim[i] >= 0.90),
            "flag_85": bool(max_sim[i] >= 0.85),
        })
    for t in (0.95, 0.90, 0.85):
        log(f"[leakage] test items with max train similarity >= {t}: {(max_sim >= t).sum()}")
    median_max_sim = float(np.median(max_sim))
    low_half = [i for i in range(len(y_test)) if max_sim[i] < median_max_sim]
    log(f"[leakage] median max-train-sim {median_max_sim:.4f}; low-similarity half n={len(low_half)} "
        f"up={sum(1 for i in low_half if y_test[i] == 1)} down={sum(1 for i in low_half if y_test[i] == -1)}")

    # union-find over train+test items: cluster test items sharing >=0.85 edges
    n_all_items = len(allvotes)
    parent = list(range(n_all_items))
    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]; a = parent[a]
        return a
    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb: parent[ra] = rb
    trUte = np.vstack([X_train, X_test])
    Str = trUte @ trUte.T
    iu, ju = np.where(np.triu(Str, k=1) >= 0.85)
    for a, b in zip(iu, ju): union(int(a), int(b))
    clusters = defaultdict(list)
    for a in range(n_all_items): clusters[find(a)].append(a)
    mixed = [c for c in clusters.values()
             if any(i < n_train for i in c) and any(i >= n_train for i in c)]
    mixed_test_members = sorted(i - n_train for c in mixed for i in c if i >= n_train)
    kept_cluster_idx = [i for i in range(len(y_test)) if i not in set(mixed_test_members)]
    log(f"[leakage] clusters containing both train and test items: {len(mixed)}; "
        f"test items in mixed clusters: {len(mixed_test_members)}; remaining n={len(kept_cluster_idx)}")
    # candidate-pool near-duplicate exposure to historical votes
    if n_cand:
        S_ca_vote = X_cand @ X_all.T
        cand_max_to_votes = S_ca_vote.max(axis=1)
        cand_dup_to_votes = int((cand_max_to_votes >= 0.85).sum())
        log(f"[leakage] candidates with max similarity >= 0.85 to a VOTED article: {cand_dup_to_votes}/{n_cand}")
    else:
        cand_dup_to_votes = 0
        cand_max_to_votes = np.zeros(0)
    stage_done("3-similarity-leakage", t0)

    # ---------------- Stage 4: C/alpha tuning on training data only --------
    t0 = time.time()
    Cs = [0.05, 0.25, 1.0, 4.0, 16.0]
    Alphas = [1, 5, 20, 50]
    cv_C, cv_alpha = {}, {}
    chosen_C, chosen_alpha = 1.0, 5
    if not SMOKE and len(y_train) >= 40 and sorted(set(y_train.tolist())) == [-1, 1]:
        folds = 4
        edges = [int(q * n_train / folds) for q in range(folds + 1)]
        for C in Cs:
            aucs = []
            for f in range(folds - 1):
                tr, va = np.arange(0, edges[f + 1]), np.arange(edges[f + 1], edges[f + 2])
                if len(set(y_train[tr].tolist())) < 2 or len(set(y_train[va].tolist())) < 2: continue
                try:
                    sc = score_lr(X_train[va], X_train[tr], y_train[tr], C)
                    aucs.append(auc(y_train[va], sc))
                except Exception as e:
                    log(f"[tune] C={C} fold {f}: {e}")
            if aucs: cv_C[C] = aucs
        for alpha in Alphas:
            aucs = []
            for f in range(folds - 1):
                tr, va = np.arange(0, edges[f + 1]), np.arange(edges[f + 1], edges[f + 2])
                if len(set(y_train[va].tolist())) < 2: continue
                tr_srcs = [vote_sources[k] for k in tr]
                va_srcs = [vote_sources[k] for k in va]
                sc = score_source_baseline(va_srcs, [allvotes[k] for k in tr], alpha)
                aucs.append(auc(y_train[va], sc))
            if aucs: cv_alpha[alpha] = aucs
        if cv_C:
            chosen_C = max(cv_C.items(), key=lambda kv: (float(np.nanmean(kv[1])), -abs(math.log10(kv[0]))))[0]
            log("[tune] LR expanding-window CV AUC per C: " +
                ", ".join(f"C={c}: {np.nanmean(v):.3f}" for c, v in sorted(cv_C.items())) + f" -> C={chosen_C}")
        if cv_alpha:
            chosen_alpha = max(cv_alpha.items(), key=lambda kv: (float(np.nanmean(kv[1])), -abs(kv[0])))[0]
            log("[tune] feed-only baseline CV AUC per alpha: " +
                ", ".join(f"a={a}: {np.nanmean(v):.3f}" for a, v in sorted(cv_alpha.items())) + f" -> alpha={chosen_alpha}")
    else:
        log("[tune] skipping inner CV (smoke or class-degenerate folds); defaults C=1.0 alpha=5")
    stage_done("4-tuning", t0)

    # ---------------- Stage 5: holdout metrics -----------------------------
    t0 = time.time()
    ctx_hold = {"C": chosen_C, "bg_centroid": centroid(X_train)}
    hold_scores = run_methods(S_te_tr, X_test, X_train, y_train, ctx_hold)
    hold_scores[BASELINE_NAME] = score_source_baseline(
        [vote_sources[n_train + i] for i in range(len(y_test))], D["train"], chosen_alpha)
    hold_metrics = {}
    for name, sc in hold_scores.items():
        if np.isnan(sc).all(): continue
        hold_metrics[name] = {"auc": auc(y_test, sc), "ap": avg_precision(y_test, sc),
                              "p10": precision_at(y_test, sc, 10), "p30": precision_at(y_test, sc, 30),
                              **tie_stats(sc)}
    log("[holdout] chronological holdout metrics:")
    for name, m in hold_metrics.items():
        log(f"    {name:36s} AUC={m['auc']:.3f} AP={m['ap']:.3f} P@10={m['p10']:.3f} P@30={m['p30']:.3f} "
            f"unique={m['n_unique']}/{m['n_scores']} maxtie={m['largest_tie_group']}")
    hold_low = {}
    yy, ss_idx = [int(y_test[i]) for i in low_half], low_half
    if sorted(set(yy)) == [-1, 1]:
        for name, sc in hold_scores.items():
            if np.isnan(sc).all(): continue
            s2 = np.asarray(sc)[ss_idx]
            hold_low[name] = {"n": len(low_half),
                              "up": sum(1 for v in yy if v == 1), "down": sum(1 for v in yy if v == -1),
                              "auc": auc(yy, s2), "ap": avg_precision(yy, s2),
                              "p10": precision_at(yy, s2, min(10, len(yy)))}
    hold_purged = {}
    kept_idx = [i for i in range(len(y_test)) if not leak_rows[i]["flag_85"]]
    yy2 = [int(y_test[i]) for i in kept_idx]
    if sorted(set(yy2)) == [-1, 1]:
        for name, sc in hold_scores.items():
            if np.isnan(sc).all(): continue
            s2 = np.asarray(sc)[kept_idx]
            hold_purged[name] = {"purged_n": len(kept_idx), "purged_up": sum(1 for v in yy2 if v == 1),
                                 "purged_down": sum(1 for v in yy2 if v == -1),
                                 "purged_auc": auc(yy2, s2), "purged_ap": avg_precision(yy2, s2)}
    yy3 = [int(y_test[i]) for i in kept_cluster_idx]
    if sorted(set(yy3)) == [-1, 1]:
        for name, sc in hold_scores.items():
            if np.isnan(sc).all(): continue
            s2 = np.asarray(sc)[kept_cluster_idx]
            hold_purged.setdefault(name, {}).update(
                {"cluster_n": len(yy3), "cluster_up": sum(1 for v in yy3 if v == 1),
                 "cluster_down": sum(1 for v in yy3 if v == -1),
                 "cluster_auc": auc(yy3, s2), "cluster_ap": avg_precision(yy3, s2)})
    stage_done("5-holdout-metrics", t0)

    # ---------------- Stage 6: unread ranking ------------------------------
    t0 = time.time()
    ranking = ranking_orders = cand_scores = method_top30_stats = None
    if n_cand:
        S_ca_all = X_cand @ X_all.T
        ctx_u = {"C": chosen_C, "bg_centroid": centroid(X_cand)}
        cand_scores = run_methods(S_ca_all, X_cand, X_all, y_all, ctx_u)
        cand_scores[BASELINE_NAME] = score_source_baseline(cand_sources, allvotes, chosen_alpha)
        ranking, ranking_orders = {}, {}
        for name, sc in cand_scores.items():
            r, order = ranks_of(sc)
            ranking[name] = {"scores": sc, "ranks": r}
            ranking_orders[name] = order
        pool_AI = topic_stats(candidates)["AI_share"]
        method_top30_stats = {}
        for name in cand_scores:
            top = ranking_orders[name][:30]
            recs = [candidates[i] for i in top]
            tt = topic_stats(recs); stq = source_stats(recs)
            method_top30_stats[name] = {"topics": tt, "source": stq,
                                        "AI_lift_vs_pool": (tt["AI_share"] / pool_AI) if pool_AI > 0 else None}
            log(f"[rank] {name:36s} top30 AI={tt['AI_count']:2d}/30 lift={method_top30_stats[name]['AI_lift_vs_pool'] or float('nan'):.2f}x distinct_sources={stq['distinct']} "
                f"unique={len(set(np.round(cand_scores[name], 9)))}/{n_cand} "
                f"largest_tie={tie_stats(cand_scores[name])['largest_tie_group']}")
    stage_done("6-unread-ranking", t0)

    # ---------------- Stage 7: bootstrap stability -------------------------
    t0 = time.time()
    N_REPS = 5 if SMOKE else 200
    boot = {"n_reps_requested": N_REPS, "skipped_no_class": 0, "completed": 0}
    boot_item_stats = {name: defaultdict(list) for name in METHOD_NAMES}
    boot_jacc = {name: [] for name in METHOD_NAMES}
    if n_cand:
        base_sets = {name: {cand_ids[i] for i in ranking_orders[name][:30]} for name in METHOD_NAMES}
        for rep in range(N_REPS):
            if rep % 20 == 0: log(f"[bootstrap] replicate {rep}/{N_REPS}")
            idx = np.random.choice(len(allvotes), size=len(allvotes), replace=True)
            Xb, yb = X_all[idx], y_all[idx]
            Sb = S_ca_all[:, idx]
            if 1 not in yb.tolist() or -1 not in yb.tolist():
                boot["skipped_no_class"] += 1
                log(f"[bootstrap] replicate {rep}: reference lost one vote class; skipped explicitly")
                continue
            ctx_b = {"C": chosen_C, "bg_centroid": centroid(X_cand)}
            sc = {}
            try:
                sc = run_methods(Sb, X_cand, Xb, yb, ctx_b)
            except Exception as e:
                boot["skipped_no_class"] += 1
                log(f"[bootstrap] replicate {rep} failed: {type(e).__name__}: {e}")
                continue
            any_ok = False
            for name in METHOD_NAMES:
                if np.isnan(sc[name]).all(): continue
                any_ok = True
                _, order = ranks_of(sc[name])
                top = {cand_ids[i] for i in order[:30]}
                bset = base_sets[name]
                boot_jacc[name].append(len(top & bset) / len(top | bset))
                rank_pos = {cand_ids[i]: r + 1 for r, i in enumerate(order)}
                for cid in set(list(top) + list(bset)):
                    boot_item_stats[name][cid].append(rank_pos.get(cid))
            if any_ok: boot["completed"] += 1
        for name in METHOD_NAMES:
            js = boot_jacc[name]
            if js:
                boot[name] = {"jaccard_mean": float(np.mean(js)), "jaccard_median": float(np.median(js)),
                              "jaccard_p25": float(np.percentile(js, 25)), "n": len(js)}
                log(f"[bootstrap] {name:36s} top30 Jaccard-vs-base mean={boot[name]['jaccard_mean']:.3f} "
                    f"median={boot[name]['jaccard_median']:.3f} q25={boot[name]['jaccard_p25']:.3f}")
    stage_done("7-bootstrap", t0)

    # ---------------- Stage 8: leave-one-downvote-out ----------------------
    t0 = time.time()
    sensitivity = []
    if n_cand:
        downvote_positions = [i for i, v in enumerate(allvotes) if v["y"] == -1]
        log(f"[loo] leave-one-downvote-out over {len(downvote_positions)} downvotes x {len(METHOD_NAMES)} methods")
        base_ranks = {name: ranking[name]["ranks"] for name in METHOD_NAMES}
        base_sets = {name: {cand_ids[i] for i in ranking_orders[name][:30]} for name in METHOD_NAMES}
        base_top100 = {name: set(cand_ids[i] for i in ranking_orders[name][:100]) for name in METHOD_NAMES}
        for dj, pos in enumerate(downvote_positions):
            keep = np.array([i for i in range(len(allvotes)) if i != pos])
            Xb, yb = X_all[keep], y_all[keep]
            Sb = S_ca_all[:, keep]
            ctx_b = {"C": chosen_C, "bg_centroid": centroid(X_cand)}
            try:
                sc = run_methods(Sb, X_cand, Xb, yb, ctx_b)
            except Exception as e:
                log(f"[loo] removal {dj} failed: {e}")
                continue
            for name in METHOD_NAMES:
                if np.isnan(sc[name]).all(): continue
                r, order = ranks_of(sc[name])
                top = {cand_ids[i] for i in order[:30]}
                base = base_sets[name]
                jacc = len(top & base) / len(top | base)
                shift = np.abs(r - base_ranks[name])
                m100 = np.array([cand_ids[i] in base_top100[name] for i in range(n_cand)])
                sensitivity.append({
                    "removed_index": pos, "removed_id": vote_ids[pos],
                    "removed_title": allvotes[pos]["title"],
                    "removed_source": allvotes[pos]["source"],
                    "removed_date": allvotes[pos]["date"],
                    "method": name, "top30_jaccard": float(jacc),
                    "max_abs_rank_shift_any": float(shift.max()),
                    "max_abs_rank_shift_top100": float(shift[m100].max()) if m100.any() else 0.0})
            if (dj + 1) % 10 == 0: log(f"[loo] progress {dj+1}/{len(downvote_positions)}")
        agg = defaultdict(list)
        for row in sensitivity: agg[(row["method"], row["removed_id"])].append(row["top30_jaccard"])
        worst = sorted((sum(v) / len(v), k) for k, v in agg.items())[:5]
        for m, k in worst:
            log(f"[loo] most destabilizing: {k[0]} downvote '{k[1][:50]}...' (mean top30 J={m:.3f})")
    stage_done("8-downvote-sensitivity", t0)

    # ---------------- Stage 9: blind labeling ------------------------------
    t0 = time.time()
    blind_rows = []
    answer = {"meta": {"seed": SEED, "generated_utc": datetime.utcnow().isoformat(timespec="seconds") + "Z",
                       "candidate_pool": n_cand, "methods": METHOD_NAMES,
                       "labels": "relevance: 0=no, 1=fine, 2=want",
                       "note": "Do not label using memory of scores; CSV is anonymized. Method names, "
                               "scores, ranks and vote labels live ONLY here."}, "items": {}}
    if n_cand:
        union_ids = []
        seen = set()
        for name in METHOD_NAMES:
            for i in ranking_orders[name][:30]:
                if cand_ids[i] not in seen:
                    seen.add(cand_ids[i]); union_ids.append(cand_ids[i])
        mid_pool = [i for i in ranking_orders["Current kNN-15"][150:150 + 500]
                    if cand_ids[i] not in seen]
        random43 = random.Random(SEED + 999)
        n_mid = min(10, len(mid_pool)) if not SMOKE else min(3, len(mid_pool))
        mid_sample = random43.sample(mid_pool, n_mid) if n_mid else []
        for i in mid_sample:
            if cand_ids[i] not in seen:
                seen.add(cand_ids[i]); union_ids.append(cand_ids[i])
        idx_by_cid = {cand_ids[i]: i for i in range(n_cand)}
        rng_ids = random.Random(SEED + 7)
        item_ids = {}
        while len(item_ids) < len(union_ids):
            cid = union_ids[len(item_ids)]
            iid = "B" + rng_ids.getrandbits(40).__format__("010x")
            item_ids[cid] = iid
        pres_order = list(range(len(union_ids)))
        random.Random(SEED + 11).shuffle(pres_order)
        mid_set = {cand_ids[i] for i in mid_sample}
        for idx in pres_order:
            cid = union_ids[idx]
            i = idx_by_cid[cid]
            excerpt = (candidates[i].get("summary") or "").replace("\n", " ").strip()
            if len(excerpt) > 500: excerpt = excerpt[:500] + "…"
            blind_rows.append({"item_id": item_ids[cid], "presentation_order": idx + 1,
                               "title": cand_titles[i], "source": cand_sources[i],
                               "url": cand_urls[i], "excerpt": excerpt,
                               "relevance": "", "duplicate_same_event_flag": "",
                               "topic_satiation_flag": "", "notes": ""})
        for cid in union_ids:
            i = idx_by_cid[cid]
            entry = {"title": cand_titles[i], "source": cand_sources[i], "url": cand_urls[i],
                     "sample_type": "mid_random" if cid in mid_set else "top30_union"}
            for name in METHOD_NAMES:
                sl = slugify(name)
                rk = int(ranking[name]["ranks"][i])
                entry[f"rank_{sl}"] = rk
                entry[f"score_{sl}"] = float(cand_scores[name][i])
                entry[f"in_top30_{sl}"] = bool(rk <= 30)
            answer["items"][item_ids[cid]] = entry
        log(f"[blind] union of top-30s: {len(union_ids) - len(mid_sample)} + {len(mid_sample)} random mid-rank "
            f"= {len(blind_rows)} items for labeling")
    stage_done("9-blind-labeling", t0)

    # ---------------- Stage 10: timing birds-eye ---------------------------
    t0 = time.time()
    timing = {"embedding_votes_seconds": t_vote_emb, "embedding_candidates_seconds": t_cand_emb,
              "embedding_failures": EMBED_FAILURES,
              "cache_rows_start": pre_rows,
              "cache_rows_end": db.execute("SELECT count(*) FROM vec").fetchone()[0]}
    if n_cand:
        reps = []
        ctx_u = {"C": chosen_C, "bg_centroid": centroid(X_cand)}
        for _ in range(3):
            t1 = time.time()
            _ = run_methods(S_ca_all, X_cand, X_all, y_all, ctx_u)
            reps.append(time.time() - t1)
        timing["vector_scoring_all8methods"] = {
            "runs_seconds": reps, "median_seconds": float(np.median(reps)),
            "per_candidate_ms": float(np.median(reps)) / max(1, n_cand) * 1000}
        log(f"[timing] vector-only scoring of all 8 contenders over {n_cand} candidates: "
            f"median {np.median(reps):.3f}s ({timing['vector_scoring_all8methods']['per_candidate_ms']:.2f} ms/candidate)")
    stage_done("11-timing", t0)

    # ---------------- near-duplicate previews in pool(+votes) --------------
    t0 = time.time()
    near_dup = {}
    if n_cand:
        Mat = np.vstack([X_cand, X_all])
        def member(i):
            return ("candidate", cand_ids[i]) if i < n_cand else ("vote", vote_ids[i - n_cand])
        def member_title(i):
            return cand_titles[i] if i < n_cand else allvotes[i - n_cand]["title"]
        Sim = Mat @ Mat.T
        for thr in (0.85, 0.90, 0.95):
            p2 = list(range(len(Mat)))
            def find2(a):
                while p2[a] != a:
                    p2[a] = p2[p2[a]]; a = p2[a]
                return a
            ii, jj = np.where(np.triu(Sim, k=1) >= thr)
            for a, b in zip(ii, jj):
                ra, rb = find2(int(a)), find2(int(b))
                if ra != rb: p2[ra] = rb
            clusters2 = defaultdict(list)
            for a in range(len(Mat)): clusters2[find2(a)].append(a)
            multi = sorted((sorted(m) for m in clusters2.values() if len(m) > 1), key=len, reverse=True)
            near_dup[float(thr)] = {
                "n_groups": len(multi), "largest": len(multi[0]) if multi else 0,
                "size_hist": {str(sz): int(c) for sz, c in sorted(Counter(len(m) for m in multi).items())},
                "examples": [
                    {"kinds": [member(i)[0] for i in m[:6]],
                     "ids": [member(i)[1] for i in m[:6]],
                     "titles": [member_title(i) for i in m[:6]]}
                    for m in multi[:12]]}
            log(f"[neardup] threshold {thr}: {len(multi)} groups; largest {near_dup[float(thr)]['largest']}")
    stage_done("12-neardup-previews", t0)
    db.close()

    # ---------------- write deliverables ----------------------------------
    write_outputs(D, leak_rows, hold_metrics, hold_low, hold_purged, median_max_sim,
                  cv_C, cv_alpha, chosen_C, chosen_alpha, cand_scores, ranking,
                  ranking_orders, method_top30_stats, boot, boot_item_stats,
                  sensitivity, blind_rows, answer, timing, near_dup,
                  n_cand, unread_error, run_start,
                  mixed_test_members, kept_idx, kept_cluster_idx,
                  cand_dup_to_votes, cand_max_to_votes, candidates, cand_ids,
                  cand_titles, cand_sources, cand_urls)

# ============================================================ output writing =
def write_outputs(D, leak_rows, hold_metrics, hold_low, hold_purged, median_max_sim,
                  cv_C, cv_alpha, chosen_C, chosen_alpha, cand_scores, ranking,
                  ranking_orders, method_top30_stats, boot, boot_item_stats,
                  sensitivity, blind_rows, answer, timing, near_dup,
                  n_cand, unread_error, run_start,
                  mixed_test_members, kept_idx, kept_cluster_idx,
                  cand_dup_to_votes, cand_max_to_votes, candidates, cand_ids,
                  cand_titles, cand_sources, cand_urls):
    log("[write] writing audit outputs to " + BASE)
    allvotes = list(D["train"]) + list(D["test"])
    vote_sources = [(v.get("source") or "").strip() or "(source unknown)" for v in allvotes]

    META = {"run_utc": datetime.utcnow().isoformat(timespec="seconds") + "Z",
            "model": H.MODEL, "seed": SEED, "smoke": SMOKE,
            "candidate_pool": n_cand,
            "train_n": len(D["train"]), "test_n": len(D["test"]),
            "test_up": D["test_up"], "test_down": D["test_down"],
            "unread_error": unread_error,
            "note": "offline evaluation only; no production state touched"}
    y_test = np.array([v["y"] for v in D["test"]])

    # monthly/weekly label summaries
    per_month, per_week = defaultdict(Counter), defaultdict(Counter)
    for v in allvotes:
        m = datetime.fromtimestamp(v["date"]).strftime("%Y-%m") if v["date"] else "(no date)"
        w = datetime.fromtimestamp(v["date"]).strftime("%G-W%V") if v["date"] else "(no date)"
        per_month[m][v["y"]] += 1
        per_week[w][v["y"]] += 1

    src_tables = {"train_up": source_stats([v for v in D["train"] if v["y"] == 1]),
                  "train_down": source_stats([v for v in D["train"] if v["y"] == -1]),
                  "test_up": source_stats([v for v in D["test"] if v["y"] == 1]),
                  "test_down": source_stats([v for v in D["test"] if v["y"] == -1]),
                  "candidates": source_stats(candidates) if n_cand else None}
    topic_tables = {"train_up": topic_stats([v for v in D["train"] if v["y"] == 1]),
                    "train_down": topic_stats([v for v in D["train"] if v["y"] == -1]),
                    "test_up": topic_stats([v for v in D["test"] if v["y"] == 1]),
                    "test_down": topic_stats([v for v in D["test"] if v["y"] == -1]),
                    "candidates": topic_stats(candidates) if n_cand else None}

    # ---- model-metrics.json
    metrics = {"meta": META, "data": {
        "raw_records": D["raw_count"], "vote_values": D["vote_values"],
        "usable": D["usable"], "up": D["up"], "down": D["down"],
        "ignored": D["ignored"], "conflicts": D["conflicts"],
        "missing_title": D["missing_title"], "empty_summary": D["empty_summary"],
        "bad_date": D["bad_date"], "dup_idents": D["dup_idents"],
        "excluded_records": D["excluded"],
        "recon_match": D["recon_match"],
        "chronological_split": {"train": len(D["train"]), "test": len(D["test"]),
                                 "test_up": D["test_up"], "test_down": D["test_down"],
                                 "train_cutoff": fmt_ts(D["train_cutoff"]),
                                 "test_start": fmt_ts(D["test_start"])},
        "monthly": {k: {"up": int(v[1]), "down": int(v[-1])} for k, v in sorted(per_month.items())},
        "weekly": {k: {"up": int(v[1]), "down": int(v[-1])} for k, v in sorted(per_week.items())},
        "source_tables": src_tables, "topic_tables": topic_tables,
        "downvote_listing": [{"date": fmt_ts(v["date"]), "split": "train" if v["id"] in D["train_ids"] else "test",
                              "source": v.get("source"), "title": v["title"],
                              "url_redacted": redact_url(v["url"])} for v in D["downvotes"]],
    }, "leakage": {
        "median_max_train_sim": median_max_sim,
        "counts_at_thresholds": {str(t): int(sum(1 for r in leak_rows if r["flag_" + ("85" if t == 0.85 else ("90" if t == 0.9 else "95"))]))
                                  for t in (0.85, 0.90, 0.95)},
        "nearest_training_items": leak_rows,
        "purged_eval": hold_purged, "low_sim_half": hold_low,
        "candidates_dup_to_voted_at_085": cand_dup_to_votes,
        "candidate_max_sim_to_votes": {"mean": float(cand_max_to_votes.mean()) if len(cand_max_to_votes) else None,
                                       "p95": float(np.percentile(cand_max_to_votes, 95)) if len(cand_max_to_votes) else None,
                                       "max": float(cand_max_to_votes.max()) if len(cand_max_to_votes) else None},
    }, "tuning": {"C_per_fold_auc": {str(c): [float(x) for x in v] for c, v in sorted(cv_C.items())},
                  "chosen_C": chosen_C,
                  "alpha_per_fold_auc": {str(a): [float(x) for x in v] for a, v in sorted(cv_alpha.items())},
                  "chosen_alpha": chosen_alpha},
        "holdout_metrics_full": hold_metrics,
        "unread_ranking": {}, "bootstrap": boot, "downvote_sensitivity": {},
        "timing": timing, "near_duplicate_groups": near_dup,
        "stage_times": stage_times}
    if cand_scores is not None:
        sens_agg = {}
        for name in METHOD_NAMES:
            rows = [s for s in sensitivity if s["method"] == name]
            sens_agg[name] = {"mean_top30_jaccard": float(np.mean([r["top30_jaccard"] for r in rows])),
                              "min_top30_jaccard": float(np.min([r["top30_jaccard"] for r in rows])),
                              "worst": min(rows, key=lambda r: r["top30_jaccard"])}
        metrics["unread_ranking"] = {
            name: {**tie_stats(cand_scores[name]),
                   "source": method_top30_stats[name]["source"],
                   "topics": method_top30_stats[name]["topics"],
                   "AI_lift_vs_pool": method_top30_stats[name]["AI_lift_vs_pool"]}
            for name in cand_scores}
        metrics["downvote_sensitivity"] = sens_agg
    Path(OUT["metrics"]).write_text(json.dumps(metrics, indent=2, default=float), encoding="utf-8")
    log(f"[write] model-metrics.json ({Path(OUT['metrics']).stat().st_size} bytes)")

    # ---- candidate-rankings.csv
    if cand_scores is not None:
        with open(OUT["rankings"], "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            head = ["rank_incumbent", "item_id", "title", "source", "url_redacted"]
            for name in cand_scores:
                head += [f"{slugify(name)}_score", f"{slugify(name)}_rank"]
            w.writerow(head)
            order = ranking_orders["Current kNN-15"]
            for r0, i in enumerate(order, 1):
                row = [r0, cand_ids[i], cand_titles[i], cand_sources[i], redact_url(cand_urls[i])]
                for name in cand_scores:
                    row += [f"{float(cand_scores[name][i]):.9f}", int(ranking[name]["ranks"][i])]
                w.writerow(row)
        log(f"[write] candidate-rankings.csv (n_cand={n_cand} rows)")

    # ---- bootstrap-stability.csv
    with open(OUT["bootstrap"], "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["method", "item_id", "title", "source", "base_rank",
                    "inclusion_frac_top30", "n_reps_seen", "mean_top30_rank_when_included",
                    "min_rank_seen", "max_rank_seen"])
        idx_by_cid = {cand_ids[i]: i for i in range(n_cand)} if n_cand else {}
        for name in METHOD_NAMES:
            stats = boot_item_stats[name]
            rows_out = []
            for cid, ranks in stats.items():
                seen_ranks = [r for r in ranks if r <= 30]
                base_r = int(ranking[name]["ranks"][idx_by_cid[cid]]) if cid in idx_by_cid else ""
                i = idx_by_cid.get(cid)
                rows_out.append([name, cid,
                                 cand_titles[i] if i is not None else "", cand_sources[i] if i is not None else "",
                                 base_r,
                                 round(len(seen_ranks) / max(1, len(ranks)), 3),
                                 len(ranks),
                                 round(float(np.mean(seen_ranks)), 1) if seen_ranks else "",
                                 min(ranks) if ranks else "", max(ranks) if ranks else ""])
            for row in sorted(rows_out, key=lambda r: (r[4] if r[4] != "" else 10 ** 9, r[0])):
                w.writerow(row)
    log("[write] bootstrap-stability.csv")

    # ---- downvote-sensitivity.csv
    with open(OUT["sensitivity"], "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["removed_vote_id", "removed_title", "removed_source", "removed_date",
                    "method", "top30_jaccard", "max_abs_rank_shift_any", "max_abs_rank_shift_top100"])
        for s in sorted(sensitivity, key=lambda r: (r["removed_index"], METHOD_NAMES.index(r["method"]))):
            w.writerow([s["removed_id"], s["removed_title"], s["removed_source"],
                        fmt_ts(s["removed_date"]), s["method"], f"{s['top30_jaccard']:.3f}",
                        f"{s['max_abs_rank_shift_any']:.0f}", f"{s['max_abs_rank_shift_top100']:.0f}"])
    log(f"[write] downvote-sensitivity.csv ({len(sensitivity)} rows)")

    # ---- blind-labeling.csv + answer-key.json
    if blind_rows:
        with open(OUT["blind"], "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=["item_id", "presentation_order", "title", "source",
                                              "url", "excerpt", "relevance", "duplicate_same_event_flag",
                                              "topic_satiation_flag", "notes"])
            w.writeheader()
            for row in sorted(blind_rows, key=lambda r: r["presentation_order"]):
                w.writerow(row)
        answer["meta"]["n_items"] = len(blind_rows)
        answer["meta"]["scoring"] = ("python3 /tmp/frirss-semantic-eval/eval-blind-labeling-score.py "
                                     "after filling the relevance column")
        Path(OUT["answer_key"]).write_text(json.dumps(answer, indent=2, default=float), encoding="utf-8")
        log(f"[write] blind-labeling.csv ({len(blind_rows)} rows) + answer-key.json")

    # ---- audit-report.md
    L = []
    write_report(L, D, leak_rows, hold_metrics, hold_low, hold_purged, median_max_sim,
                 cv_C, cv_alpha, chosen_C, chosen_alpha, cand_scores, ranking, ranking_orders,
                 method_top30_stats, boot, boot_item_stats, sensitivity, blind_rows,
                 timing, near_dup, n_cand, unread_error, META, per_month, per_week,
                 src_tables, topic_tables, mixed_test_members, kept_idx, kept_cluster_idx,
                 cand_dup_to_votes, answer)
    Path(OUT["report"]).write_text("\n".join(L) + "\n", encoding="utf-8")
    log(f"[write] audit-report.md ({Path(OUT['report']).stat().st_size} bytes)")

# ============================================================ report =========
def _f3(v):
    try:
        x = float(v)
        return f"{x:.3f}" if x == x else "—"
    except (TypeError, ValueError):
        return "—"

def write_report(L, D, leak_rows, hold_metrics, hold_low, hold_purged, median_max_sim,
                 cv_C, cv_alpha, chosen_C, chosen_alpha, cand_scores, ranking, ranking_orders,
                 method_top30_stats, boot, boot_item_stats, sensitivity, blind_rows,
                 timing, near_dup, n_cand, unread_error, META, per_month, per_week,
                 src_tables, topic_tables, mixed_test_members, kept_idx, kept_cluster_idx,
                 cand_dup_to_votes, answer):
    A = L.append
    allvotes = list(D["train"]) + list(D["test"])
    A("# FriRSS semantic ranking audit (offline)")
    A("")
    A(f"- Run (UTC): **{META['run_utc']}**; model `{H.MODEL}`; seed {SEED}; smoke={SMOKE}.")
    A("- Offline evaluation only: no FriRSS/FreshRSS production code, ranking, article state, or "
      "configuration was changed. The existing SQLite vector cache was reused (batched additions only).")
    A(f"- Raw vote records: **{D['raw_count']}** ({dict(D['vote_values'])}). Established helper `load_votes` "
      f"-> usable **{D['usable']}** = {D['up']} up / {D['down']} down; ignored={D['ignored']}, "
      f"label conflicts={D['conflicts']}. Reconstruction matched exactly: {D['recon_match']}.")
    A(f"- Chronological split (helper convention, {int(0.8*len(allvotes))}/{len(allvotes)}): "
      f"train **{len(D['train'])}**, holdout **{len(D['test'])}** (up {D['test_up']} / down {D['test_down']}); "
      f"train cutoff {fmt_ts(D['train_cutoff'])}, holdout starts {fmt_ts(D['test_start'])}.")
    A(f"- Unread candidates: **{n_cand}**." + (f" **Unread fetch FAILED:** `{unread_error}`." if unread_error else ""))
    A("- Interpretation caution: holdout class mix is ~34% negative while training is ~9%; 56 items with "
      "19 negatives cannot separate methods statistically. Treat metric gaps below a few points as noise.")
    A("")
    A("## 1. Data reconciliation")
    A("")
    A(f"- Missing title: {D['missing_title']} raw records; empty title+summary+content: {D['empty_summary']}; "
      f"unparseable/absent timestamps: {D['bad_date']}.")
    A(f"- Duplicate canonical-URL groups: {D['dup_idents']}; conflicting-label groups: {D['conflict_idents']}.")
    A(f"- Dedup accounts for raw − usable: {D['raw_count']} − {len(D['excluded'])} excluded = "
      f"{D['raw_count'] - len(D['excluded'])} survivors (helper says {D['usable']}).")
    if D["excluded"]:
        A("")
        A("### The excluded raw records")
        A("")
        A("| raw idx | vote | date | source | title | reason | kept survivor |")
        A("|---:|---|---|---|---|---|---|")
        for e in D["excluded"]:
            A(f"| {e['raw_index']} | {'up' if e['y'] == 1 else 'down'} | {fmt_ts(e['date'])} | "
              f"{e['source'][:40]} | {e['title'][:70]} | {e['reason']} | "
              f"{fmt_ts(e['kept_date'])} {(e['kept_title'] or '')[:50]} |")
    A("")
    A("### The 40 downvotes")
    A("")
    A("| date | split | source | title | URL (redacted) |")
    A("|---|---|---|---|---|")
    for v in D["downvotes"]:
        A(f"| {fmt_ts(v['date'])} | {'train' if v['id'] in D['train_ids'] else 'test'} | "
          f"{(v.get('source') or '')[:26]} | {v['title'][:80]} | {redact_url(v['url'])} |")
    A("")
    A("### Labels by month")
    A("")
    A("| month | up | down |")
    A("|---|---:|---:|")
    for m in sorted(per_month):
        A(f"| {m} | {per_month[m][1]} | {per_month[m][-1]} |")
    A("")
    A("### Labels by ISO week (last 12 weeks)")
    A("")
    A("| week | up | down |")
    A("|---|---:|---:|")
    for w in sorted(per_week)[-12:]:
        A(f"| {w} | {per_week[w][1]} | {per_week[w][-1]} |")
    A("")
    bysrc = defaultdict(Counter)
    for v in allvotes:
        bysrc[(v.get("source") or "").strip() or "(source unknown)"][v["y"]] += 1
    A("### Labels by source (all with downvotes, then top by volume)")
    A("")
    A("| source | up | down |")
    A("|---|---:|---:|")
    ordered = sorted(bysrc.items(), key=lambda kv: (-kv[1][-1], -sum(kv[1].values())))
    for s, cnt in ordered[:14]:
        A(f"| {s[:60]} | {cnt[1]} | {cnt[-1]} |")
    A("")
    A("## 2. Similarity & leakage")
    A("")
    A(f"Per-test-item maximum cosine similarity to any training item: median **{median_max_sim:.4f}**. "
      f"Threshold flags (single-linkage to train items):")
    A("")
    A("| threshold | flagged test items |")
    A("|---:|---:|")
    for t, key in ((0.85, "flag_85"), (0.90, "flag_90"), (0.95, "flag_95")):
        A(f"| ≥{t} | {sum(1 for r in leak_rows if r[key])} / {len(leak_rows)} |")
    A("")
    flagged = [r for r in leak_rows if r["flag_85"]]
    if flagged:
        A("### Flagged test÷train pairs (likely near-duplicate / same-event coverage)")
        A("")
        A("| test item (label, date) | max sim | nearest train item (label, date) |")
        A("|---|---:|---|")
        for r in flagged:
            A(f"| {r['test_title'][:70]} ({'up' if r['test_label']==1 else 'down'}, {fmt_ts(r['test_date'])}) | "
              f"{r['nn_sim']:.4f} | {r['nn_title'][:70]} ({'up' if r['nn_label']==1 else 'down'}, {fmt_ts(r['nn_date'])}) |")
        A("")
    A(f"Union-find clusters over train+test at cosine ≥ 0.85: **{len(mixed_test_members)} test items** sit "
      f"in clusters that also contain training items; evaluations that drop them are below.")
    A("")
    if hold_purged:
        A("### Purged / grouped holdout evaluation")
        A("")
        A("| method | purge@0.85 n (up/down) | AUC | AP | cluster n (up/down) | AUC | AP |")
        A("|---|---|---:|---:|---|---:|---:|")
        for name, pr in hold_purged.items():
            A(f"| {name} | {pr.get('purged_n','—')} ({pr.get('purged_up','')}/{pr.get('purged_down','')}) | "
              f"{_f3(pr.get('purged_auc'))} | {_f3(pr.get('purged_ap'))} | "
              f"{pr.get('cluster_n','—')} ({pr.get('cluster_up','')}/{pr.get('cluster_down','')}) | "
              f"{_f3(pr.get('cluster_auc'))} | {_f3(pr.get('cluster_ap'))} |")
        A("")
    if hold_low:
        A("### Lower-similarity half (below median max-train-sim)")
        A("")
        A("| method | n (up/down) | AUC | AP | P@10 |")
        A("|---|---|---:|---:|---:|")
        for name, m in hold_low.items():
            A(f"| {name} | {m['n']} ({m['up']}/{m['down']}) | {m['auc']:.3f} | {m['ap']:.3f} | {m['p10']:.3f} |")
        A("")
    if n_cand:
        A(f"- Candidate pool: {cand_dup_to_votes} of {n_cand} unread items sit within cosine 0.85 of an "
          f"already-voted article — these are re-surfacing near-duplicates of articles the user has already "
          f"judged; they are part of the calibration problem.")
    A("")
    A("## 3. Baselines, topics and sources")
    A("")
    A("Feed-only baseline: P(like|source) with Laplace-style smoothing toward the training like-rate, "
      f"alpha={chosen_alpha} (chosen on training data only via expanding-window CV among "
      f"{sorted(cv_alpha) if cv_alpha else [1, 5, 20, 50]}). Uses no text at all.")
    A("")
    A("AI / LLM topic prevalence (regex keyword heuristic over title+summary — approximate, biased toward "
      "explicit vocabulary; not ground truth):")
    A("")
    A("| pool | n | AI count | AI share |")
    A("|---|---:|---:|---:|")
    for k in ("train_up", "train_down", "test_up", "test_down", "candidates"):
        tt = topic_tables[k]
        if tt is None: continue
        A(f"| {k} | {tt['n']} | {tt['AI_count']} | {tt['AI_share']:.1%} |")
    A("")
    A("- Read AI concentration against the unread-pool share (last row), never the historical label shares alone.")
    A("- The lift numbers below use that base rate.")
    if cand_scores is not None:
        pool_AI = topic_tables["candidates"]["AI_share"]
        A("")
        A("### Per-method top-30 composition")
        A("")
        A("| method | AI / LLM in top 30 | top-30 AI lift vs pool | distinct sources |")
        A("|---|---:|---:|---:|")
        for name in METHOD_NAMES + [BASELINE_NAME]:
            ms = method_top30_stats[name]
            lift = ms["AI_lift_vs_pool"]
            A(f"| {name} | {ms['topics']['AI_count']}/30 | "
              f"{f'{lift:.2f}x' if lift is not None else 'n/a'} | {ms['source']['distinct']} |")
    A("")
    A("### Source composition")
    A("")
    A("| pool | n | distinct sources | top 5 sources (counts) |")
    A("|---|---:|---:|---|")
    for k in ("train_up", "train_down", "test_up", "test_down", "candidates"):
        st = src_tables[k]
        if st is None: continue
        tops = "; ".join(f"{s} ({n})" for s, n in st["top"][:5])
        A(f"| {k} | {st['n']} | {st['distinct']} | {tops[:160]} |")
    if cand_scores is not None:
        A("")
        A("| method top-30 | distinct sources | top 5 sources (counts) |")
        A("|---|---:|---|")
        for name in METHOD_NAMES + [BASELINE_NAME]:
            st = method_top30_stats[name]["source"]
            tops = "; ".join(f"{s} ({n})" for s, n in st["top"][:5])
            A(f"| {name} | {st['distinct']} | {tops[:160]} |")
    A("")
    A("## 4. Historical holdout comparison")
    A("")
    A(f"L2 logistic regression: C selected on training data only via expanding-window CV; fold AUCs: "
      + (", ".join(f"C={c}: {np.nanmean(v):.3f}" for c, v in sorted(cv_C.items())) if cv_C else "n/a") +
      f" → **C={chosen_C}**. With ~20 negatives per training fold this tuning is a *diagnostic*, not "
      f"validated model selection; defaults would give the same ranking table shape.")
    A("")
    A("| method | ROC-AUC | AP | P@10 | P@30 | distinct scores | largest tie group |")
    A("|---|---:|---:|---:|---:|---:|---:|")
    for name, m in hold_metrics.items():
        A(f"| {name} | {m['auc']:.3f} | {m['ap']:.3f} | {m['p10']:.3f} | {m['p30']:.3f} | "
          f"{m['n_unique']}/{m['n_scores']} | {m['largest_tie_group']} |")
    A("")
    A("Previous run (same 223/56 split, no purging): every method AUC ≈ 0.987–0.999, AP ≈ 0.994–0.999, "
      "P@10 = 1.0 — saturated and not separable at this sample size. The purged and low-similarity metrics "
      "above are the informative ones; the current feed's ranking behavior is what actually matters and is "
      "reported in §6–§7.")
    A("")
    A("Note on hybrids: the previous 15/30/50% positive-centroid blends were dropped from the contender "
      "list. Their useful information is covered by `Feed-background contrast` (pure positive-centroid "
      "priors vs. the unread pool) and they were a source of arbitrariness in weighting.")
    A("")
    A("## 5. Bootstrap stability")
    A("")
    A(f"{boot['n_reps_requested']} resamples of the full usable-vote reference set (with replacement), "
      f"{boot['completed']} completed, {boot['skipped_no_class']} skipped (replicate missing a vote class). "
      "Top-30 Jaccard similarity against the base (unresampled) ranking:")
    A("")
    A("| method | mean | median | lower quartile |")
    A("|---|---:|---:|---:|")
    for name in METHOD_NAMES:
        b = boot.get(name)
        if not b:
            continue
        A(f"| {name} | {b['jaccard_mean']:.3f} | {b['jaccard_median']:.3f} | {b['jaccard_p25']:.3f} |")
    A("")
    A("Stability is a consistency property, not a relevance property — do not use it alone to pick a winner. "
      "Per-item inclusion rates and rank variation are in `bootstrap-stability.csv`.")
    A("")
    A("## 6. Leave-one-downvote-out sensitivity")
    A("")
    if sensitivity:
        A("| method | mean top-30 Jaccard vs base | worst removal (title / ΔJ) | median max rank shift in base top-100 |")
        A("|---|---:|---|---:|")
        for name in METHOD_NAMES:
            rows = [r for r in sensitivity if r["method"] == name]
            if not rows: continue
            js = [r["top30_jaccard"] for r in rows]
            worst = min(rows, key=lambda r: r["top30_jaccard"])
            med_shift = float(np.median([r["max_abs_rank_shift_top100"] for r in rows]))
            A(f"| {name} | {np.mean(js):.3f} | {worst['removed_title'][:60]} / Δ{worst['top30_jaccard']:.2f} | {med_shift:.1f} |")
        A("")
        A("Full per-removal detail: `downvote-sensitivity.csv`. The method most fragile to single "
          "downvotes usually shares an event cluster with a heavily-linked upvote — see §2.")
    else:
        A("_(skipped — no unread candidate pool)_")
    A("")
    A("## 7. Runtime and diversity diagnostics")
    A("")
    A(f"- Embedding time (separate from scoring): votes {timing['embedding_votes_seconds']:.1f}s; "
      f"unread candidates {timing['embedding_candidates_seconds']:.1f}s; failures "
      f"{len(timing['embedding_failures'])}.")
    if "vector_scoring_all8methods" in timing:
        v = timing["vector_scoring_all8methods"]
        A(f"- Vector-only scoring of all 8 contenders over {n_cand} candidates: median {v['median_seconds']:.3f}s "
          f"({v['per_candidate_ms']:.2f} ms/candidate).")
    A(f"- SQLite cache rows: {timing['cache_rows_start']} → {timing['cache_rows_end']}.")
    if near_dup:
        for thr, nd in sorted(near_dup.items()):
            A(f"- Near-duplicate groups at cosine ≥ {thr}: {nd['n_groups']} groups; largest {nd['largest']}; "
              f"size histogram {nd['size_hist']}.")
    if near_dup:
        for thr, nd in sorted(near_dup.items()):
            A("")
            A(f"### Near-duplicate preview @ ≥{thr} (12 largest groups, 6 titles each; `vote` = already "
              "voted historical article, `candidate` = current unread)")
            A("")
            for ex in nd["examples"]:
                A("- " + " | ".join(f"[{k}] {(Ti or '')[:52]}" for k, Ti in zip(ex["kinds"], ex["titles"])))
    A("")
    A("- Relevance scoring and diversity reranking are kept **separate**: no crude AI/topic penalty was added. "
      "Any diversity layer should be an explicit rerank step measured against the blind labels.")
    A("- Nothing here changes production ranking or article state.")
    A("")
    A("## 8. Blind labeling pack")
    A("")
    if blind_rows:
        n_mid = sum(1 for cid, e in answer["items"].items() if e["sample_type"] == "mid_random")
        A(f"- `blind-labeling.csv`: **{len(blind_rows)} items** — union of every contender's top 30, "
          f"deduplicated by canonical URL, plus {n_mid} "
          "random mid-ranked control items (ranks ~150–650 of the incumbent ordering), presented in "
          "randomized anonymized order with opaque item IDs.")
        A("- Label each row: `relevance: 0 = no, 1 = fine, 2 = want`. Optional `duplicate_same_event_flag` "
          "and `topic_satiation_flag` (mark y if the feed is hammering the same story).")
        A("- Method names, scores and ranks are **only** in `answer-key.json` — do not read it before labeling.")
        A("- After labeling: `python3 /tmp/frirss-semantic-eval/eval-blind-labeling-score.py` — computes "
          "P@30 and nDCG@30 per method, treats unlabeled top-30 items as non-relevant, does a paired "
          "bootstrap against `Current kNN-15`, and writes blind-eval-report.md.")
    else:
        A("_(not produced — unread pool unavailable)_")
    A("")
    A("## 9. Limitations")
    A("")
    A("- 56-item holdout with 19 negatives; the training negative rate (~9%) differs sharply from the "
      "holdout rate (~34%). metric differences of a few points of AUC/AP are noise at this n.")
    A("- Feed-background contrast uses the candidate pool as its background for ranking the unread feed, "
      "e.g. `score = cos(v, c_pos) − cos(v, c_pool)`; for the holdout its background is the train pool "
      "centroid — the two tables are related constructions, not identical ones.")
    A("- The keyword topic counts are proxies; use lift vs. the unread pool and human labels, not counts.")
    A("- All historical validations are resample-and-purge sensitivity diagnostics until blind labels are scored.")
    A("- Bootstrap jaccard measures self-consistency only; a very stable method can still be uniformly wrong.")
    A("")
    A("## Stage timings")
    A("")
    for k in sorted(stage_times):
        A(f"- {k}: {stage_times[k]:.1f}s")

# ============================================================ entry ----------
if __name__ == "__main__":
    try:
        main()
        log("=" * 70)
        log(f"AUDIT COMPLETE — {datetime.utcnow().isoformat(timespec='seconds')}Z")
        log("=" * 70)
        missing = []
        for k, p in OUT.items():
            f = Path(p)
            if not f.exists() or f.stat().st_size == 0:
                missing.append(p)
        if missing:
            log(f"VALIDATION WARNING — missing/empty outputs: {missing}")
            sys.exit(2)
        for k, p in sorted(OUT.items()):
            if k == "score_script":
                continue
            log(f"  OK {p} ({Path(p).stat().st_size} bytes)")
    except SystemExit:
        raise
    except Exception:
        import traceback
        log("FATAL: audit failed")
        traceback.print_exc()
        sys.exit(1)
