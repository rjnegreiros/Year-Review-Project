(function () {
    "use strict";

    /* =====================================================================
       CHAVES DE ARMAZENAMENTO LOCAL
       ===================================================================== */
    const STORAGE_KEY = "nexus_retrospectiva_v2_data";
    const PREFS_KEY = "nexus_retrospectiva_v2_prefs";

    /* =====================================================================
       UTILITÁRIOS SEGUROS
       ===================================================================== */
    function esc(str) {
      return String(str == null ? "" : str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    let coversMapCache = null;

    /* =====================================================================
       STEAM REPLAY — busca via Cloudflare Worker (todos os jogos do ano)
       ===================================================================== */
    const STEAM_WORKER_URL = "https://steam-replay-proxy.juuniinhoo-negreiros.workers.dev";
    const STEAM_APPNAMES_CACHE_KEY = "nexus_steam_appnames_cache_v2";

    const KNOWN_STEAM_APPS = {
      960090: "Bloons TD 6",
      1623730: "Palworld",
      306130: "The Elder Scrolls Online",
      105600: "Terraria",
      489830: "The Elder Scrolls V: Skyrim Special Edition",
      377160: "Fallout 4",
      3620: "Killing Floor",
      413150: "Stardew Valley",
      275850: "No Man's Sky",
      588430: "Fallout Shelter",
      381210: "Dead by Daylight",
      1452760: "Punhos do Repúdio",
      673950: "Farm Together",
      1252780: "Bloons Monkey City",
      4160290: "FIND KITTENS 7: Cookie Town",
      897330: "Coloring Pixels",
      1166290: "Death and Taxes",
      824000: "Hokko Life",
      1392340: "Shop Tycoon: Prepare your wallet"
    };

    function parseSteamReplayInput(input) {
      const txt = String(input || "").trim();
      const m = txt.match(/\/replay\/(\d{17})\/(\d{4})/);
      if (m) return { steamId: m[1], year: m[2] };
      if (/^\d{17}$/.test(txt)) return { steamId: txt, year: appState.activeYear };
      return null;
    }

    async function resolveSteamAppNames(appids) {
      const unique = [...new Set(appids.map(String).filter((id) => /^\d+$/.test(id)))];
      const names = {};
      let localCache = {};
      try {
        localCache = JSON.parse(localStorage.getItem(STEAM_APPNAMES_CACHE_KEY) || "{}");
      } catch (_) { localCache = {}; }

      const missing = [];
      unique.forEach((id) => {
        if (KNOWN_STEAM_APPS[id]) names[id] = KNOWN_STEAM_APPS[id];
        else if (localCache[id]) names[id] = localCache[id];
        else missing.push(id);
      });

      if (!missing.length) return names;

      // Busca em lotes de 20 para respeitar o limite de subrequisições do Worker
      const CHUNK = 20;
      for (let i = 0; i < missing.length; i += CHUNK) {
        const batch = missing.slice(i, i + CHUNK);
        try {
          const res = await fetch(`${STEAM_WORKER_URL}/appnames?appids=${batch.join(",")}`);
          if (res.ok) {
            const remote = await res.json();
            Object.assign(names, remote);
            Object.assign(localCache, remote);
          }
        } catch (_) { /* silencioso */ }
      }

      try {
        localStorage.setItem(STEAM_APPNAMES_CACHE_KEY, JSON.stringify(localCache));
      } catch (_) {}

      return names;
    }

    async function syncSteamReplayFromWorker(input, force = false) {
      const parsed = parseSteamReplayInput(input);
      if (!parsed) {
        showToast("Cole um link válido da retrospectiva ou um Steam ID de 17 dígitos.");
        return false;
      }

      showToast("Buscando retrospectiva na Steam…");

      try {
        const forceParam = force ? "&force=1" : "";
        const res = await fetch(
          `${STEAM_WORKER_URL}/?steamid=${encodeURIComponent(parsed.steamId)}&year=${encodeURIComponent(parsed.year)}${forceParam}`
        );
        const raw = await res.json().catch(() => null);

        if (!res.ok) {
          throw new Error((raw && raw.error) ? raw.error : "HTTP " + res.status);
        }
        if (!raw) {
          throw new Error("Resposta inválida do servidor Steam.");
        }

        const statsRoot    = raw?.response?.stats || raw?.stats || raw;
        const playtime     = statsRoot?.playtime_stats || {};
        const total        = playtime?.total_stats || {};
        const topGamesArr  = Array.isArray(playtime?.games) ? playtime.games : [];
        const gameSummary  = Array.isArray(playtime?.game_summary) ? playtime.game_summary : [];
        const months       = Array.isArray(playtime?.months) ? playtime.months : [];
        const summary      = playtime?.summary_stats || {};
        const byNumbers    = playtime?.by_numbers || {};
        const distribution = raw?.response?.distribution || {};

        const hasData =
          total.total_playtime_seconds != null ||
          total.total_sessions != null ||
          topGamesArr.length > 0 ||
          gameSummary.length > 0;

        if (!hasData) {
          console.warn("JSON recebido sem dados de playtime:", raw);
          showToast("A API retornou sem dados de jogo para este perfil/ano.");
          return false;
        }

        if (!appState.years[parsed.year]) {
          appState.years[parsed.year] = buildDefaultYear2026();
          appState.years[parsed.year].profile.tagline = "TEMPORADA " + parsed.year;
        }
        appState.activeYear = parsed.year;
        const st = appState.years[parsed.year].steam;

        // ---- Totais gerais ----
        const totalSeconds = Number(total.total_playtime_seconds) || 0;
        if (total.total_playtime_seconds != null) {
          st.hours = Math.round(totalSeconds / 3600);
        }
        if (total.total_sessions != null) {
          st.totalSessions = total.total_sessions;
        }

        // ---- Controle vs. teclado/mouse ----
        if (total.controller_playtime_percentagex100 != null) {
          const ctrl = Math.round(total.controller_playtime_percentagex100 / 100);
          const kb = Math.max(0, 100 - ctrl);
          st.inputSetup = `Teclado/Mouse ${kb}% • Controle ${ctrl}%`;
        }

        // ---- Streak ----
        if (playtime.playtime_streak?.longest_consecutive_days != null) {
          st.streakDays = playtime.playtime_streak.longest_consecutive_days;
          if (playtime.playtime_streak.rtime_start != null) {
            st.streakStart = playtime.playtime_streak.rtime_start;
          }
          if (Array.isArray(playtime.playtime_streak.streak_games)) {
            st.streakGamesCount = playtime.playtime_streak.streak_games.length;
          }
        }

        // ---- Conquistas (summary_stats) ----
        if (summary.total_achievements != null) {
          st.achievements = summary.total_achievements;
        }
        if (summary.total_rare_achievements != null) {
          st.rareAchievements = summary.total_rare_achievements;
        }
        if (summary.total_games_with_achievements != null) {
          st.gamesWithAchievements = summary.total_games_with_achievements;
        }

        // ---- Comunidade (by_numbers) ----
        st.community = {
          screenshotsShared: byNumbers.screenshots_shared,
          giftsSent: byNumbers.gifts_sent,
          loyaltyReactions: byNumbers.loyalty_reactions,
          writtenReviews: byNumbers.written_reviews,
          guidesSubmitted: byNumbers.guides_submitted,
          workshopContributions: byNumbers.workshop_contributions,
          badgesEarned: byNumbers.badges_earned,
          friendsAdded: byNumbers.friends_added,
          forumPosts: byNumbers.forum_posts,
          workshopSubscriptions: byNumbers.workshop_subscriptions
        };

        // ---- Percentis vs. média do Steam ----
        st.steamPercentiles = {
          gamesPlayedPct: byNumbers.games_played_pct,
          achievementsPct: byNumbers.achievements_pct,
          streakPct: byNumbers.game_streak_pct,
          gamesPlayedAvg: byNumbers.games_played_avg,
          achievementsAvg: byNumbers.achievements_avg,
          streakAvg: byNumbers.game_streak_avg
        };

        // ---- Mix de lançamentos (distribution) ----
        st.releaseMix = {
          newReleases: distribution.new_releases,
          recentReleases: distribution.recent_releases,
          classicReleases: distribution.classic_releases
        };

        // ---- Mapa de segundos exatos do Top 10 (playtime.games) ----
        const exactSecondsByApp = {};
        topGamesArr.forEach((g) => {
          if (g.appid && g.stats && g.stats.total_playtime_seconds != null) {
            exactSecondsByApp[g.appid] = Number(g.stats.total_playtime_seconds) || 0;
          }
        });

        // ---- Lista COMPLETA de jogos (game_summary traz todos os jogos do ano) ----
        const sourceGames = gameSummary.length ? gameSummary : topGamesArr;

        const allGamesRaw = sourceGames.map((g) => {
          const appid = g.appid;
          const pctX100 = Number(
            g.total_playtime_percentagex100 ??
            g.stats?.total_playtime_percentagex100 ??
            0
          );
          const exactSec = exactSecondsByApp[appid];
          const seconds = exactSec != null
            ? exactSec
            : Math.round(totalSeconds * (pctX100 / 10000));
          const sessions = Number(
            g.total_sessions ??
            g.stats?.total_sessions ??
            0
          );
          const playedController = Boolean(
            g.played_controller ??
            (g.stats?.controller_sessions > 0)
          );
          return {
            appid,
            pctX100,
            pct: pctX100 / 100,
            seconds,
            hours: Math.round((seconds / 3600) * 10) / 10,
            sessions,
            newThisYear: Boolean(g.new_this_year),
            playedController,
            releaseDate: g.rtime_release_date || null,
            firstPlayed: g.rtime_first_played_lifetime || g.rtime_first_played || null
          };
        })
        .filter((g) => g.appid)
        .sort((a, b) => (b.seconds - a.seconds) || (b.sessions - a.sessions));

        // Resolve todos os nomes (com cache local + Worker em lotes)
        if (allGamesRaw.length) {
          showToast(`Carregando nomes de ${allGamesRaw.length} jogos…`, 4000);
        }
        const names = await resolveSteamAppNames(allGamesRaw.map((g) => g.appid));

        st.items = allGamesRaw.map((g) => {
          const title = names[g.appid] || `Jogo #${g.appid}`;
          const statusParts = [];
          if (g.pct > 0) statusParts.push(`${g.pct.toFixed(1)}% do tempo`);
          if (g.sessions > 0) statusParts.push(`${g.sessions} sessões`);
          if (g.newThisYear) statusParts.push(`🆕 ${parsed.year}`);
          if (g.playedController) statusParts.push("🎮 Controle");
          return {
            appid: g.appid,
            title,
            hours: g.hours,
            seconds: g.seconds,
            sessions: g.sessions,
            pct: g.pct,
            newThisYear: g.newThisYear,
            playedController: g.playedController,
            achievements: null, // o Replay não traz conquistas individuais por jogo
            status: statusParts.join(" • ") || "—"
          };
        });

        // Contagem total de jogos do ano
        st.gamesPlayed = st.items.length || gameSummary.length || topGamesArr.length;
        st.topGame = st.items[0]?.title || st.topGame;

        // ---- Atividade mensal (12 valores, Jan..Dez) ----
        if (months.length) {
          const monthlySeconds = Array(12).fill(0);
          months.forEach((m) => {
            const ts = Number(m.rtime_month) || 0;
            if (!ts) return;
            const idx = new Date(ts * 1000).getUTCMonth();
            if (idx >= 0 && idx < 12) {
              monthlySeconds[idx] += (m?.stats?.total_playtime_seconds || 0);
            }
          });
          st.monthlySeconds = monthlySeconds;
        }

        // ---- Metadados ----
        st.steamAccountId = statsRoot?.account_id || st.steamAccountId;
        st.replaySyncedAt = new Date().toISOString();

        persistLocalState();
        renderYearSelect();
        renderHero();
        renderGrid();

        // Se o modal de detalhes da Steam estiver aberto, atualiza na hora
        if (currentDetailCat === "steam" && document.getElementById("detailModal")?.classList.contains("open")) {
          document.getElementById("detailBody").innerHTML = buildSteamDetailHtml(getYearData().steam);
        }

        showToast(`✨ Retrospectiva Steam carregada (${st.items.length} jogos)!`);
        return true;
      } catch (err) {
        console.error("Erro no Worker Steam:", err);
        showToast("Erro ao buscar retrospectiva: " + err.message);
        return false;
      }
    }

    window.syncSteamReplayFromWorker = syncSteamReplayFromWorker;

        /* =====================================================================
       TRAKT — histórico de filmes e séries
       ===================================================================== */
    const TRAKT_WORKER_URL = "https://trackt.juuniinhoo-negreiros.workers.dev";
    const TRAKT_USER_KEY = "nexus_trakt_username";

    function parseTraktInput(input) {
      const txt = String(input || "").trim();
      if (!txt) return null;
      // URL do app de histórico: app.trakt.tv/history?date=2026-01-02
      const appMatch = txt.match(/app\.trakt\.tv\/history(?:\?.*?\bdate=(\d{4})-(\d{2})-(\d{2}))?/i);
      if (appMatch) {
        const year = appMatch[1] || String(appState.activeYear);
        return { username: null, year, startDate: appMatch[1] ? `${appMatch[1]}-${appMatch[2]}-${appMatch[3]}` : null };
      }
      // URL de perfil: trakt.tv/users/rjnegreiros
      const userMatch = txt.match(/trakt\.tv\/users\/([^\/\?#]+)/i);
      if (userMatch) return { username: userMatch[1], year: String(appState.activeYear) };
      // Username puro
      if (/^[a-zA-Z0-9_.-]+$/.test(txt)) return { username: txt, year: String(appState.activeYear) };
      return null;
    }

    function traktPosterUrl(images, kind = "poster") {
      if (!images) return "";

      const arr =
        images[kind] ||
        images.poster ||
        images.screenshot ||
        images.thumb ||
        images.fanart;

      if (!Array.isArray(arr) || !arr.length) return "";

      let url = arr[0];
      if (typeof url === "object" && url !== null) {
        url = url.full || url.medium || url.thumb || "";
      }

      url = String(url || "").trim();
      if (!url) return "";

      // URLs do Trakt às vezes vêm sem protocolo: "media.trakt.tv/..."
      if (/^\/\//.test(url)) return "https:" + url;
      if (!/^https?:\/\//i.test(url)) return "https://" + url;

      return url;
    }

    function traktToggleCinema(traktId) {
      if (traktId == null) return;
      const y = getYearData();
      y.movies = y.movies || {};
      y.movies.cinemaIds = y.movies.cinemaIds || {};
      const id = String(traktId);
      if (y.movies.cinemaIds[id]) delete y.movies.cinemaIds[id];
      else y.movies.cinemaIds[id] = true;

      persistLocalState();
      if (currentDetailCat === "movies" && document.getElementById("detailModal")?.classList.contains("open")) {
        document.getElementById("detailBody").innerHTML = buildTraktDetailHtml(getYearData().movies);
      }
    }
    window.traktToggleCinema = traktToggleCinema;

    const TRAKT_MAX_FEATURED = 8;

    function traktItemId(item) {
      return String(item?.traktId ?? item?.ids?.trakt ?? item?.title ?? "").trim();
    }

    function traktCoverKey(kind, item) {
      const id = typeof item === "object" ? traktItemId(item) : String(item || "").trim();
      return id ? `${kind}:${id}` : "";
    }

    function getTraktAvailableCoverItems(movies) {
      const t = (movies && movies.trakt) || {};
      const shows = Array.isArray(t.topShows) ? t.topShows : [];
      const mvList = Array.isArray(t.moviesList) ? t.moviesList : [];
      const map = new Map();

      shows.forEach((s) => {
        const poster = traktPosterUrl(s.images);
        const key = traktCoverKey("show", s);
        if (!key || !poster || map.has(key)) return;
        map.set(key, {
          key,
          kind: "show",
          id: traktItemId(s),
          title: s.title || "",
          poster,
          sub: `${fmtNum(s.episodes)} eps`
        });
      });

      mvList.forEach((mv) => {
        const poster = traktPosterUrl(mv.images);
        const key = traktCoverKey("movie", mv);
        if (!key || !poster || map.has(key)) return;
        map.set(key, {
          key,
          kind: "movie",
          id: traktItemId(mv),
          title: mv.title || "",
          poster,
          sub: `${fmtNum(mv.watches)}x`
        });
      });

      return map;
    }

    function getTraktFeaturedKeys(movies) {
      const available = getTraktAvailableCoverItems(movies);
      const saved = Array.isArray(movies?.featuredCovers)
        ? movies.featuredCovers.map(String).filter((k) => available.has(k))
        : [];
      if (saved.length) return saved.slice(0, TRAKT_MAX_FEATURED);
      return [...available.keys()].slice(0, TRAKT_MAX_FEATURED);
    }

    function getTraktFeaturedItems(movies) {
      const available = getTraktAvailableCoverItems(movies);
      return getTraktFeaturedKeys(movies).map((k) => available.get(k)).filter(Boolean);
    }

    function traktToggleFeatured(kind, rawId) {
      const id = String(rawId || "").trim();
      if (!id || (kind !== "show" && kind !== "movie")) return;

      const y = getYearData();
      y.movies = y.movies || {};
      const available = getTraktAvailableCoverItems(y.movies);
      const key = `${kind}:${id}`;
      if (!available.has(key)) {
        showToast("Este item não possui capa disponível para fixar.");
        return;
      }

      const current = getTraktFeaturedKeys(y.movies).slice();
      const idx = current.indexOf(key);

      if (idx >= 0) {
        current.splice(idx, 1);
      } else {
        if (current.length >= TRAKT_MAX_FEATURED) {
          showToast(`Você já escolheu ${TRAKT_MAX_FEATURED} capas para o card. Desafixe uma antes de adicionar outra.`);
          return;
        }
        current.push(key);
      }

      y.movies.featuredCovers = current;
      persistLocalState();
      renderGrid();

      if (currentDetailCat === "movies" && document.getElementById("detailModal")?.classList.contains("open")) {
        const body = document.getElementById("detailBody");
        if (body) {
          const modalScroll = body.scrollTop;
          const showsScroll = body.querySelector(".trakt-shows-grid")?.scrollTop || 0;
          const moviesScroll = body.querySelector(".trakt-movies-list")?.scrollTop || 0;
          const daysScroll = body.querySelector(".trakt-days-list")?.scrollTop || 0;
          body.innerHTML = buildTraktDetailHtml(getYearData().movies);
          body.scrollTop = modalScroll;
          const nextShows = body.querySelector(".trakt-shows-grid");
          const nextMovies = body.querySelector(".trakt-movies-list");
          const nextDays = body.querySelector(".trakt-days-list");
          if (nextShows) nextShows.scrollTop = showsScroll;
          if (nextMovies) nextMovies.scrollTop = moviesScroll;
          if (nextDays) nextDays.scrollTop = daysScroll;
        }
      }
    }
    window.traktToggleFeatured = traktToggleFeatured;

        const TRAKT_MAX_FEATURED_MOVIES = 8;

    function getTraktAvailableMovieCoverItems(movies) {
      const t = (movies && movies.trakt) || {};
      const mvList = Array.isArray(t.moviesList) ? t.moviesList : [];
      const map = new Map();

      mvList.forEach((mv) => {
        const poster = traktPosterUrl(mv.images);
        const key = traktCoverKey("movie", mv);
        if (!key || !poster || map.has(key)) return;
        map.set(key, {
          key,
          id: traktItemId(mv),
          title: mv.title || "",
          poster,
          year: mv.year || null,
          watches: num(mv.watches)
        });
      });

      return map;
    }

    function getTraktFeaturedMovieKeys(movies) {
      const available = getTraktAvailableMovieCoverItems(movies);
      const saved = Array.isArray(movies?.featuredMovieCovers)
        ? movies.featuredMovieCovers.map(String).filter((k) => available.has(k))
        : [];
      if (saved.length) return saved.slice(0, TRAKT_MAX_FEATURED_MOVIES);
      return [...available.keys()].slice(0, TRAKT_MAX_FEATURED_MOVIES);
    }

    function getTraktFeaturedMovieItems(movies) {
      const available = getTraktAvailableMovieCoverItems(movies);
      return getTraktFeaturedMovieKeys(movies).map((k) => available.get(k)).filter(Boolean);
    }

    function traktToggleFeaturedMovie(rawId) {
      const id = String(rawId || "").trim();
      if (!id) return;

      const y = getYearData();
      y.movies = y.movies || {};
      const available = getTraktAvailableMovieCoverItems(y.movies);
      const key = `movie:${id}`;

      if (!available.has(key)) {
        showToast("Este filme não possui capa disponível para fixar.");
        return;
      }

      const current = getTraktFeaturedMovieKeys(y.movies).slice();
      const idx = current.indexOf(key);

      if (idx >= 0) {
        current.splice(idx, 1);
      } else {
        if (current.length >= TRAKT_MAX_FEATURED_MOVIES) {
          showToast(`Você já escolheu ${TRAKT_MAX_FEATURED_MOVIES} capas de filmes. Desafixe uma antes de adicionar outra.`);
          return;
        }
        current.push(key);
      }

      y.movies.featuredMovieCovers = current;
      persistLocalState();
      renderGrid();

      if (currentDetailCat === "movies" && document.getElementById("detailModal")?.classList.contains("open")) {
        const body = document.getElementById("detailBody");
        if (body) {
          const modalScroll = body.scrollTop;
          const moviesScroll = body.querySelector(".trakt-movies-list")?.scrollTop || 0;
          body.innerHTML = buildTraktDetailHtml(getYearData().movies);
          body.scrollTop = modalScroll;
          const nextMovies = body.querySelector(".trakt-movies-list");
          if (nextMovies) nextMovies.scrollTop = moviesScroll;
        }
      }
    }
    window.traktToggleFeaturedMovie = traktToggleFeaturedMovie;

    function traktResetFeaturedMovies() {
      const y = getYearData();
      if (y.movies) delete y.movies.featuredMovieCovers;
      persistLocalState();
      renderGrid();
      if (currentDetailCat === "movies" && document.getElementById("detailModal")?.classList.contains("open")) {
        document.getElementById("detailBody").innerHTML = buildTraktDetailHtml(getYearData().movies);
      }
      showToast("Linha de filmes do card restaurada para a seleção automática.");
    }
    window.traktResetFeaturedMovies = traktResetFeaturedMovies;

    function traktResetFeatured() {
      const y = getYearData();
      if (y.movies) delete y.movies.featuredCovers;
      persistLocalState();
      renderGrid();
      if (currentDetailCat === "movies" && document.getElementById("detailModal")?.classList.contains("open")) {
        document.getElementById("detailBody").innerHTML = buildTraktDetailHtml(getYearData().movies);
      }
      showToast("Capas do card restauradas para a seleção automática.");
    }
    window.traktResetFeatured = traktResetFeatured;

    function steamPlaceholderUri(title) {
      const safe = String(title || "Steam").replace(/[<>&'"]/g, "").slice(0, 20);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300">` +
        `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
        `<stop offset="0%" stop-color="#1e3a5f"/><stop offset="100%" stop-color="#0b1220"/>` +
        `</linearGradient></defs>` +
        `<rect width="200" height="300" fill="url(#g)"/>` +
        `<text x="100" y="140" font-size="44" text-anchor="middle" font-family="sans-serif">🎮</text>` +
        `<text x="100" y="185" font-size="13" font-weight="700" fill="#c7d5e0" text-anchor="middle" font-family="system-ui,sans-serif">${safe}</text>` +
        `<text x="100" y="210" font-size="10" fill="#66c0f4" text-anchor="middle" font-family="monospace">SEM CAPA</text>` +
        `</svg>`;
      return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    }

    function buildTraktMonthlyBars(monthly) {
      if (!Array.isArray(monthly) || !monthly.length) return "";
      const vals = monthly.map((m) => Number(m.total) || 0);
      const max = Math.max(...vals, 1);
      const cols = vals.map((v, i) => {
        const pct = (v / max) * 100;
        const h = (pct > 0 && pct < 3) ? 3 : pct;
        return `<div class="smb-col" title="${STEAM_MONTH_LABELS[i]} • ${v} itens">
                  <div class="smb-bar trakt-bar" style="height:${h.toFixed(1)}%"></div>
                </div>`;
      }).join("");
      const labels = STEAM_MONTH_LABELS.map((m) => `<span>${m.slice(0, 1)}</span>`).join("");
      return `<div class="steam-monthly-bars">${cols}</div>
              <div class="steam-monthly-labels">${labels}</div>`;
    }

    function aggregateTraktHistory(items) {
      const history = [];
      const showsByKey = new Map();
      const moviesByKey = new Map();
      const daysMap = new Map();
      const monthlyEpisodes = Array(12).fill(0);
      const monthlyMovies = Array(12).fill(0);
      let totalEpisodes = 0, totalMovies = 0, totalMinutes = 0;

      for (const it of items) {
        if (!it || !it.watched_at) continue;
        const date = new Date(it.watched_at);
        if (isNaN(date.getTime())) continue;

        const dayKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
        const monthIdx = date.getMonth();

        if (it.type === "episode" && it.episode && it.show) {
          const ep = it.episode;
          const show = it.show;
          const runtime = Number(ep.runtime || show.runtime || 0);
          totalEpisodes++;
          monthlyEpisodes[monthIdx]++;
          totalMinutes += runtime;

          const entry = {
            watchedAt: it.watched_at,
            type: "episode",
            showTitle: show.title,
            showYear: show.year || null,
            showIds: show.ids || {},
            season: ep.season,
            number: ep.number,
            episodeTitle: ep.title || "",
            runtime: ep.runtime || null,
            images: (ep.images && ep.images.screenshot && ep.images.screenshot.length)
              ? ep.images
              : (show.images || null)
          };
          history.push(entry);

          const key = (show.ids && show.ids.trakt) || show.title;
          if (!showsByKey.has(key)) {
            showsByKey.set(key, {
              traktId: show.ids?.trakt || null,
              title: show.title,
              year: show.year || null,
              ids: show.ids || {},
              images: show.images || null,
              episodes: 0,
              minutes: 0,
              seasons: new Set()
            });
          }
          const s = showsByKey.get(key);
          s.episodes++;
          s.minutes += runtime;
          if (ep.season != null) s.seasons.add(ep.season);

          if (!daysMap.has(dayKey)) daysMap.set(dayKey, []);
          daysMap.get(dayKey).push(entry);
        } else if (it.type === "movie" && it.movie) {
          const mv = it.movie;
          const runtime = Number(mv.runtime || 0);
          totalMovies++;
          monthlyMovies[monthIdx]++;
          totalMinutes += runtime;

          const entry = {
            watchedAt: it.watched_at,
            type: "movie",
            title: mv.title,
            year: mv.year || null,
            ids: mv.ids || {},
            runtime: mv.runtime || null,
            images: mv.images || null
          };
          history.push(entry);

          const key = (mv.ids && mv.ids.trakt) || mv.title;
          if (!moviesByKey.has(key)) {
            moviesByKey.set(key, {
              traktId: mv.ids?.trakt || null,
              title: mv.title,
              year: mv.year || null,
              ids: mv.ids || {},
              images: mv.images || null,
              runtime: runtime,
              watches: 0,
              lastWatchedAt: it.watched_at
            });
          }
          const m = moviesByKey.get(key);
          m.watches++;
          if (new Date(it.watched_at) > new Date(m.lastWatchedAt)) {
            m.lastWatchedAt = it.watched_at;
          }

          if (!daysMap.has(dayKey)) daysMap.set(dayKey, []);
          daysMap.get(dayKey).push(entry);
        }
      }

      const topShows = [...showsByKey.values()]
        .sort((a, b) => (b.episodes - a.episodes) || (b.minutes - a.minutes));
      const moviesList = [...moviesByKey.values()]
        .sort((a, b) => (b.watches - a.watches) || (new Date(b.lastWatchedAt) - new Date(a.lastWatchedAt)));

      const days = [...daysMap.entries()].map(([date, list]) => ({
        date,
        count: list.length,
        items: list.sort((a, b) => new Date(b.watchedAt) - new Date(a.watchedAt))
      })).sort((a, b) => b.date.localeCompare(a.date));

      return {
        history,
        topShows,
        moviesList,
        days,
        monthly: monthlyEpisodes.map((e, i) => ({
          episodes: e,
          movies: monthlyMovies[i],
          total: e + monthlyMovies[i]
        })),
        totalEpisodes,
        totalMovies,
        totalMinutes,
        hoursWatched: Math.round(totalMinutes / 60),
        seriesCount: showsByKey.size,
        moviesCount: moviesByKey.size
      };
    }

    function traktShiftDate(dateStr, days) {
      const d = new Date(dateStr + "T00:00:00Z");
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    }

    function traktAddDays(dateStr, days) {
      const d = new Date(dateStr + "T00:00:00Z");
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    }

    function traktDiffDays(startStr, endStr) {
      return Math.round((new Date(endStr + "T00:00:00Z") - new Date(startStr + "T00:00:00Z")) / 86400000);
    }

    async function syncTraktHistoryFromWorker(input, yearOverride, force = false) {
      const year = String(yearOverride || appState.activeYear);
      const yearStart = new Date(Number(year), 0, 1).getTime();
      const yearEnd   = new Date(Number(year) + 1, 0, 1).getTime();

      const typed = String(input || "").trim();
      const parsedInput = typed ? parseTraktInput(typed) : null;
      if (typed && !parsedInput) {
        showToast("Informe um usuário ou link de perfil válido do Trakt.");
        return false;
      }
      const username = parsedInput?.username || "";

      showToast(`Buscando histórico Trakt (${year})...`);

      const allItems = [];
      const seen = new Set();
      let page = 1;
      const MAX_PAGES = 150;

      try {
        while (page <= MAX_PAGES) {
          const url = `${TRAKT_WORKER_URL}/sync-history?page=${page}&limit=100${username ? "&user=" + encodeURIComponent(username) : ""}`;
          const res = await fetch(url, { cache: "no-store" });

          if (res.status === 401) {
            showToast("A conta principal do Trakt precisa ser reautorizada pelo dono do site.", 4500);
            return false;
          }

          if (res.status === 429) {
            const retryAfter = parseInt(res.headers.get("Retry-After") || "8", 10);
            showToast(`Trakt limitou. Aguardando ${retryAfter}s...`, 3000);
            await new Promise((r) => setTimeout(r, retryAfter * 1000));
            continue;
          }

          if (!res.ok) {
            const body = await res.json().catch(() => null);
            throw new Error((body && body.error) || `HTTP ${res.status}`);
          }

          const items = await res.json();
          if (!Array.isArray(items) || items.length === 0) break;

          let oldestTs = Infinity;
          for (const it of items) {
            if (!it || !it.watched_at) continue;
            const ts = new Date(it.watched_at).getTime();
            if (!isFinite(ts)) continue;
            if (ts < oldestTs) oldestTs = ts;

            if (ts < yearStart || ts >= yearEnd) continue;

            const key = [
              it.type || "",
              it.watched_at || "",
              it.movie?.ids?.trakt || "",
              it.episode?.ids?.trakt || "",
              it.show?.ids?.trakt || ""
            ].join("|");

            if (!seen.has(key)) {
              seen.add(key);
              allItems.push(it);
            }
          }

          if (page === 1) {
            showToast(`Trakt: página 1 (${items.length} itens). Buscando mais...`, 2500);
          }

          // Para apenas quando a página já contém itens anteriores ao ano alvo
          if (oldestTs < yearStart) break;

          page++;
          await new Promise((r) => setTimeout(r, 350));
        }

        if (!allItems.length) {
          showToast("Nenhum item encontrado para este ano.");
          return false;
        }

        // ---- Enriquecer com runtime e pôster via /meta em LOTES (evita limite de 50 subrequests) ----
        const showIds = [...new Set(allItems.filter(it => it.show?.ids?.trakt).map(it => it.show.ids.trakt))];
        const movieIds = [...new Set(allItems.filter(it => it.movie?.ids?.trakt).map(it => it.movie.ids.trakt))];

        const meta = { shows: {}, movies: {} };
        const BATCH_SIZE = 15;

        const fetchMetaBatch = async (showsBatch, moviesBatch) => {
          const params = new URLSearchParams();
          if (showsBatch.length) params.set("shows", showsBatch.join(","));
          if (moviesBatch.length) params.set("movies", moviesBatch.join(","));
          if (![...params.keys()].length) return;

          try {
            const res = await fetch(`${TRAKT_WORKER_URL}/meta?${params.toString()}`, { cache: "no-store" });
            if (res.ok) {
              const data = await res.json();
              Object.assign(meta.shows, data.shows || {});
              Object.assign(meta.movies, data.movies || {});
            }
          } catch (_) {}
          await new Promise((r) => setTimeout(r, 150));
        };

        // Lotes de séries
        for (let i = 0; i < showIds.length; i += BATCH_SIZE) {
          await fetchMetaBatch(showIds.slice(i, i + BATCH_SIZE), []);
        }
        // Lotes de filmes
        for (let i = 0; i < movieIds.length; i += BATCH_SIZE) {
          await fetchMetaBatch([], movieIds.slice(i, i + BATCH_SIZE));
        }

        for (const it of allItems) {
          if (it.type === "episode" && it.episode && it.show) {
            const sid = it.show.ids?.trakt;
            const sm = meta.shows[sid] || {};
            it.episode.runtime = sm.runtime || 24;
            it.show.images = { poster: [sm.poster || `media.trakt.tv/shows/${sid}/medium/poster.webp`] };
          } else if (it.type === "movie" && it.movie) {
            const mid = it.movie.ids?.trakt;
            const mm = meta.movies[mid] || {};
            it.movie.runtime = mm.runtime || 100;
            it.movie.images = { poster: [mm.poster || `media.trakt.tv/movies/${mid}/medium/poster.webp`] };
          }
        }

        if (!appState.years[year]) {
          appState.years[year] = buildDefaultYear2026();
          appState.years[year].profile.tagline = "TEMPORADA " + year;
        }
        const y = appState.years[year];
        y.movies = y.movies || {};
        y.movies.traktSyncedAt = new Date().toISOString();
        if (username) {
          const previous = String(y.movies.traktUsername || "").toLowerCase();
          if (previous && previous !== username.toLowerCase()) {
            delete y.movies.cinemaIds;
            delete y.movies.featuredCovers;
          }
          y.movies.traktUsername = username;
          try { localStorage.setItem(TRAKT_USER_KEY, username); } catch (_) {}
        }

        const agg = aggregateTraktHistory(allItems);

        y.movies.moviesCount = agg.moviesCount;
        y.movies.seriesCount = agg.seriesCount;
        y.movies.hoursWatched = agg.hoursWatched;

        y.movies.trakt = {
          totalEpisodes: agg.totalEpisodes,
          totalMovies: agg.totalMovies,
          totalMinutes: agg.totalMinutes,
          seriesCount: agg.seriesCount,
          moviesCount: agg.moviesCount,
          topShows: agg.topShows.slice(0, 20).map((s) => ({
            traktId: s.traktId, title: s.title, year: s.year, ids: s.ids, images: s.images,
            episodes: s.episodes,
            hours: Math.round((s.minutes / 60) * 10) / 10,
            minutes: s.minutes,
            seasonsCount: s.seasons.size
          })),
          moviesList: agg.moviesList.map((m) => ({
            traktId: m.traktId, title: m.title, year: m.year, ids: m.ids, images: m.images,
            watches: m.watches, runtime: m.runtime, lastWatchedAt: m.lastWatchedAt
          })),
          monthly: agg.monthly,
          days: agg.days.slice(0, 400).map((d) => ({
            date: d.date, count: d.count,
            items: d.items.slice(0, 40).map((it) => ({
              type: it.type,
              title: it.type === "movie" ? it.title : `${it.showTitle} • T${it.season}E${it.number}`,
              episodeTitle: it.type === "episode" ? it.episodeTitle : null,
              season: it.season, number: it.number,
              showTitle: it.showTitle, showYear: it.showYear,
              ids: it.ids || it.showIds, runtime: it.runtime,
              images: it.images, watchedAt: it.watchedAt
            }))
          }))
        };

        const topMovie = agg.moviesList[0];
        const topShow  = agg.topShows[0];
        const lastMovie = [...agg.moviesList]
          .sort((a, b) => new Date(b.lastWatchedAt || 0) - new Date(a.lastWatchedAt || 0))[0] || topMovie;

        y.movies.topTitle =
          (topMovie && topMovie.title) ||
          (topShow && topShow.title) ||
          y.movies.topTitle;

        y.movies.topShow = topShow ? {
          title: topShow.title,
          episodes: topShow.episodes,
          year: topShow.year || null
        } : null;

        y.movies.lastMovie = lastMovie ? {
          title: lastMovie.title,
          year: lastMovie.year || null,
          watches: lastMovie.watches || 0,
          lastWatchedAt: lastMovie.lastWatchedAt || null
        } : null;

        y.movies.spoilerNote =
          `Em ${year} foram ${fmtNum(agg.totalMovies)} visualizações de filmes ` +
          `(${fmtNum(agg.moviesCount)} títulos únicos) e ${fmtNum(agg.totalEpisodes)} episódios ` +
          `de ${fmtNum(agg.seriesCount)} séries — cerca de ${fmtNum(agg.hoursWatched)}h no total.`;

        y.movies.items = [
          ...agg.moviesList.slice(0, 5).map((m) => ({
            title: m.title, type: "Filme", rating: 5,
            note: `${m.watches} visualizaç${m.watches === 1 ? "ão" : "ões"}${m.runtime ? " • " + m.runtime + " min" : ""}`,
            images: m.images, ids: m.ids, year: m.year
          })),
          ...agg.topShows.slice(0, 5).map((s) => ({
            title: s.title, type: "Série", rating: 5,
            note: `${s.episodes} eps • ${Math.round((s.minutes / 60) * 10) / 10}h`,
            images: s.images, ids: s.ids, year: s.year
          }))
        ];

        persistLocalState();
        renderYearSelect();
        renderHero();
        renderGrid();
        if (currentDetailCat === "movies" && document.getElementById("detailModal")?.classList.contains("open")) {
          document.getElementById("detailBody").innerHTML = buildTraktDetailHtml(getYearData().movies);
        }

        showToast(`✨ Trakt: ${agg.totalMovies} filmes, ${agg.totalEpisodes} episódios em ${agg.seriesCount} séries.`);
        return true;
      } catch (err) {
        console.error("Erro Trakt:", err);
        showToast("Erro Trakt: " + err.message);
        return false;
      }
    }

    window.syncTraktHistoryFromWorker = syncTraktHistoryFromWorker;

        /* =====================================================================
       XBOX — busca via Cloudflare Worker (OpenXBL)
       ===================================================================== */
    const XBOX_WORKER_URL = "https://xbox-proxy.juuniinhoo-negreiros.workers.dev"; // troque pela URL real do seu Worker
    const XBOX_GAMERTAG_KEY = "nexus_xbox_gamertag";

    function parseXboxInput(input) {
      const txt = String(input || "").trim();
      if (!txt) return "";
      const m = txt.match(/\/user\/([^\/\?#]+)/i);
      if (m) return decodeURIComponent(m[1]);
      return txt;
    }

    function fmtXboxHours(minutes) {
      const m = Number(minutes) || 0;
      if (!m) return "—";
      const h = m / 60;
      return h >= 10 ? `${Math.round(h)}h` : `${h.toFixed(1)}h`;
    }

    function fmtXboxDate(iso) {
      if (!iso) return "—";
      try {
        const d = new Date(iso);
        if (isNaN(d.getTime())) return "—";
        return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
      } catch (_) {
        return "—";
      }
    }

    async function syncXboxFromWorker(input, force = false) {
      const query = parseXboxInput(input) || localStorage.getItem(XBOX_GAMERTAG_KEY) || "";
      if (!query) {
        showToast("Informe seu gamertag ou XUID do Xbox.");
        return false;
      }
      try { localStorage.setItem(XBOX_GAMERTAG_KEY, query); } catch (_) {}

      const year = appState.activeYear;
      const yearStart = new Date(`${year}-01-01T00:00:00.000Z`).getTime();
      const yearEnd = new Date(`${Number(year) + 1}-01-01T00:00:00.000Z`).getTime();

      showToast(`Buscando jogos Xbox de ${query}...`);

      try {
        const param = /^\d{10,}$/.test(query)
          ? `xuid=${encodeURIComponent(query)}`
          : `gamertag=${encodeURIComponent(query)}`;
        const res = await fetch(`${XBOX_WORKER_URL}/?${param}&_t=${Date.now()}`, { cache: "no-store" });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || data.error) {
          throw new Error((data && data.error) || `HTTP ${res.status}`);
        }

        const titlesAll = Array.isArray(data.titles) ? data.titles : [];
        const yearTitles = titlesAll.filter((t) => {
          if (!t.lastPlayed) return false;
          const ts = new Date(t.lastPlayed).getTime();
          return isFinite(ts) && ts >= yearStart && ts < yearEnd;
        });

        if (!yearTitles.length) {
          showToast(`Nenhum jogo Xbox com atividade em ${year}.`);
          return false;
        }

        yearTitles.sort((a, b) => (new Date(b.lastPlayed) - new Date(a.lastPlayed)) || ((b.gs || 0) - (a.gs || 0)));

        const items = yearTitles.map((t) => ({
          title: t.name || "Jogo Xbox",
          titleId: t.titleId || "",
          gs: Number(t.gs) || 0,
          totalGs: Number(t.totalGs) || 0,
          achievements: Number(t.achievements) || 0,
          totalAchievements: Number(t.totalAchievements) || 0,
          progress: Number(t.progress) || 0,
          hours: Math.round(((Number(t.minutesPlayed) || 0) / 60) * 10) / 10,
          minutes: Number(t.minutesPlayed) || 0,
          lastPlayed: t.lastPlayed || null,
          cover: t.cover || null,
          status: `${Number(t.gs) || 0}/${Number(t.totalGs) || 0} GS • ${Number(t.achievements) || 0}/${Number(t.totalAchievements) || 0} conquistas`
        }));

        const gamerscoreYearSum = items.reduce((acc, it) => acc + (it.gs || 0), 0);
        const achievementsSum = items.reduce((acc, it) => acc + (it.achievements || 0), 0);
        const top = items[0];

        if (!appState.years[year]) {
          appState.years[year] = buildDefaultYear2026();
          appState.years[year].profile.tagline = "TEMPORADA " + year;
        }
        const y = appState.years[year];
        y.xbox = y.xbox || {};
        y.xbox.gamertag = data.gamertag || query;
        y.xbox.xuid = data.xuid || null;
        y.xbox.gamerscoreTotal = Number(data.gamerscoreTotal) || 0;
        y.xbox.gamerscoreYear = gamerscoreYearSum || y.xbox.gamerscoreYear || 0;
        y.xbox.achievements = achievementsSum || y.xbox.achievements || 0;
        y.xbox.gamesPlayed = items.length;
        y.xbox.topGame = top ? top.title : y.xbox.topGame;
        y.xbox.items = items;

        const validIds = new Set(items.map((g) => String(g.titleId || g.title)));
        if (Array.isArray(y.xbox.featuredIds) && y.xbox.featuredIds.length) {
          y.xbox.featuredIds = y.xbox.featuredIds
            .map(String)
            .filter((id) => validIds.has(id));
        }
        if (!Array.isArray(y.xbox.featuredIds) || !y.xbox.featuredIds.length) {
          y.xbox.featuredIds = items.slice(0, 8).map((g) => String(g.titleId || g.title));
        }

        y.xbox.syncedAt = new Date().toISOString();

        persistLocalState();
        renderYearSelect();
        renderHero();
        renderGrid();
        if (currentDetailCat === "xbox" && document.getElementById("detailModal")?.classList.contains("open")) {
          document.getElementById("detailBody").innerHTML = buildXboxDetailHtml(getYearData().xbox);
        }
        showToast(`✨ Xbox: ${items.length} jogos em ${year} • ${fmtNum(gamerscoreYearSum)} GS • ${fmtNum(achievementsSum)} conquistas`);
        return true;
      } catch (err) {
        console.error("Erro Xbox:", err);
        showToast("Erro Xbox: " + err.message);
        return false;
      }
    }

    window.syncXboxFromWorker = syncXboxFromWorker;

    function getXboxFeaturedIds(y) {
      const x = y && y.xbox ? y.xbox : {};
      const items = Array.isArray(x.items) ? x.items : [];
      const validIds = new Set(items.map((g) => String(g.titleId || g.title)));

      if (Array.isArray(x.featuredIds) && x.featuredIds.length) {
        const filtered = x.featuredIds.map(String).filter((id) => validIds.has(id));
        if (filtered.length) return filtered.slice(0, 8);
      }
      return items.slice(0, 8).map((g) => String(g.titleId || g.title));
    }

    function getXboxFeaturedItems(y) {
      const x = y && y.xbox ? y.xbox : {};
      const items = Array.isArray(x.items) ? x.items : [];
      const ids = getXboxFeaturedIds(y);
      const byId = new Map(items.map((g) => [String(g.titleId || g.title), g]));
      const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
      return ordered.length ? ordered : items.slice(0, 8);
    }

    function xboxToggleFeatured(titleId) {
      const id = String(titleId || "").trim();
      if (!id) return;

      const y = getYearData();
      y.xbox = y.xbox || {};
      const items = Array.isArray(y.xbox.items) ? y.xbox.items : [];
      if (!items.length) return;

      let featured = getXboxFeaturedIds(y);
      const idx = featured.indexOf(id);

      if (idx >= 0) {
        featured.splice(idx, 1);
      } else {
        if (featured.length >= 8) {
          showToast("Você já escolheu 8 jogos para o card. Desafixe um antes de adicionar outro.");
          return;
        }
        featured.push(id);
      }

      y.xbox.featuredIds = featured;
      persistLocalState();
      renderGrid();

      if (currentDetailCat === "xbox" && document.getElementById("detailModal")?.classList.contains("open")) {
        updateXboxGamesView();
        const countEl = document.getElementById("xboxFeaturedCountLabel");
        if (countEl) countEl.textContent = `${featured.length}/8 fixados no card`;
      }
    }
    window.xboxToggleFeatured = xboxToggleFeatured;

    function renderXboxGameRow(g, i) {
      const cover = g.cover ? esc(g.cover) : "";
      const y = getYearData();
      const featuredIds = getXboxFeaturedIds(y);
      const id = String(g.titleId || g.title);
      const isFeatured = featuredIds.includes(id);

      return `
        <div class="rank-item steam-game-row xbox-game-row${isFeatured ? " featured" : ""}">
          <div class="rank-num">${i + 1}</div>
          ${cover
            ? `<img class="xbox-game-cover" src="${cover}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>`
            : `<div class="xbox-game-cover xbox-game-cover-empty">🎮</div>`}
          <div class="rank-main">
            <strong>${esc(g.title || "Jogo Xbox")}</strong>
            <span>${esc(g.status || "")}${g.hours ? " • " + g.hours + "h" : ""}${g.lastPlayed ? " • último: " + fmtXboxDate(g.lastPlayed) : ""}</span>
          </div>
          <div class="rank-right">${fmtNum(g.gs)} GS</div>
          <button type="button" class="xbox-pin-btn${isFeatured ? " active" : ""}"
                  title="${isFeatured ? "Remover do card" : "Fixar capa no card"}"
                  data-id="${esc(id)}" onclick="event.stopPropagation(); xboxToggleFeatured(this.dataset.id)">📌</button>
        </div>`;
    }

    function updateXboxGamesView() {
      const y = getYearData();
      const all = (y.xbox && Array.isArray(y.xbox.items)) ? y.xbox.items : [];
      const q = (document.getElementById("xboxGamesSearch")?.value || "").trim().toLowerCase();
      const sort = document.getElementById("xboxGamesSort")?.value || "recent";

      let list = all.slice();
      if (q) list = list.filter((g) => String(g.title || "").toLowerCase().includes(q));

      if (sort === "recent") {
        list.sort((a, b) => new Date(b.lastPlayed || 0) - new Date(a.lastPlayed || 0));
      } else if (sort === "gs") {
        list.sort((a, b) => (Number(b.gs) || 0) - (Number(a.gs) || 0));
      } else if (sort === "hours") {
        list.sort((a, b) => (Number(b.minutes) || 0) - (Number(a.minutes) || 0));
      } else if (sort === "alpha") {
        list.sort((a, b) => String(a.title || "").localeCompare(String(b.title || ""), "pt-BR"));
      }

      const host = document.getElementById("xboxGamesList");
      const label = document.getElementById("xboxGamesCountLabel");
      if (label) {
        label.textContent = q
          ? `${list.length} de ${all.length} jogos (filtro: “${q}”)`
          : `${all.length} jogos jogados no ano`;
      }
      if (!host) return;
      host.innerHTML = list.length
        ? list.map((g, i) => renderXboxGameRow(g, i)).join("")
        : `<div class="help-txt">Nenhum jogo encontrado para o filtro informado.</div>`;
    }
    window.updateXboxGamesView = updateXboxGamesView;

    function buildXboxDetailHtml(x) {
      x = x || {};
      const items = Array.isArray(x.items) ? x.items : [];
      const totalGsYear = Number(x.gamerscoreYear) || 0;
      const totalGs = Number(x.gamerscoreTotal) || 0;
      const ach = Number(x.achievements) || 0;
      const goal = Number(x.gamerscoreGoal) || 10000;
      const pctGoal = clamp((totalGsYear / Math.max(1, goal)) * 100, 0, 100);

      return `
        <div class="steam-detail-grid">
          <div class="steam-detail-tile">
            <small>Gamerscore no ano</small>
            <strong>+${fmtNum(totalGsYear)}</strong>
            <span>${Math.round(pctGoal)}% da meta (${fmtNum(goal)})</span>
          </div>
          <div class="steam-detail-tile">
            <small>Gamerscore total</small>
            <strong>${fmtNum(totalGs)}</strong>
            <span>${x.gamertag ? "@" + esc(x.gamertag) : ""}</span>
          </div>
          <div class="steam-detail-tile">
            <small>Conquistas (jogos do ano)</small>
            <strong>${fmtNum(ach)}</strong>
            <span>${fmtNum(items.length)} jogos jogados</span>
          </div>
          <div class="steam-detail-tile">
            <small>Mais jogado / recente</small>
            <strong style="font-size:15px;">${esc(x.topGame || "—")}</strong>
            <span>${x.syncedAt ? "Sincronizado em " + fmtXboxDate(x.syncedAt) : ""}</span>
          </div>
        </div>

        <div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
            <div class="card-tag">🎮 Jogos do ano (${fmtNum(items.length)})</div>
            <span id="xboxFeaturedCountLabel" class="help-txt">${getXboxFeaturedIds(getYearData()).length}/8 fixados no card</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
            <input type="text" id="xboxGamesSearch" class="input"
                   style="flex:1;min-width:180px;padding:7px 10px;font-size:12.5px;"
                   placeholder="Filtrar jogos por nome..."
                   oninput="updateXboxGamesView()" />
            <select id="xboxGamesSort" class="select-pill" style="height:34px;font-size:12.5px;"
                    onchange="updateXboxGamesView()">
              <option value="recent">Jogados mais recentemente</option>
              <option value="gs">Mais Gamerscore</option>
              <option value="hours">Mais horas</option>
              <option value="alpha">Ordem alfabética</option>
            </select>
          </div>
          <div class="rank-list" id="xboxGamesList" style="max-height:440px;overflow-y:auto;padding-right:4px;">
            ${items.map((g, i) => renderXboxGameRow(g, i)).join("") || `<div class="help-txt">Nenhum jogo carregado ainda. Informe seu gamertag e clique em Buscar.</div>`}
          </div>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <input type="text" id="xboxGamertagInputModal" class="input mono"
                 style="flex:1;min-width:220px;"
                 placeholder="Gamertag ou XUID do Xbox..."
                 value="${esc(x.gamertag || localStorage.getItem(XBOX_GAMERTAG_KEY) || "")}"
                 onclick="event.stopPropagation()" />
          <button type="button" class="btn btn-primary btn-sm"
                  onclick="event.stopPropagation(); syncXboxFromWorker(document.getElementById('xboxGamertagInputModal').value)">
            Buscar
          </button>
          <button type="button" class="btn btn-sm"
                  title="Buscar dados atualizados"
                  onclick="event.stopPropagation(); syncXboxFromWorker(document.getElementById('xboxGamertagInputModal').value, true)">
            🔄 Atualizar
          </button>
        </div>
      `;
    }

const YTM_UPLOADS_MAP_KEY = "nexus_ytm_uploads_map_v1";
    let ytmStaticMapCache = null;

    function fmtYtMinutes(minutes) {
      const m = Number(minutes) || 0;
      if (!m) return "0m";
      if (m >= 60) {
        const h = m / 60;
        return h >= 10 ? `${Math.round(h)}h` : `${h.toFixed(1)}h`;
      }
      return `${Math.round(m)}m`;
    }

    function extractYtVideoId(input) {
      const s = String(input || "").trim();
      if (!s) return "";
      if (/^[a-zA-Z0-9_-]{8,16}$/.test(s)) return s;
      try {
        const u = new URL(s.startsWith("http") ? s : "https://" + s);
        const v = u.searchParams.get("v");
        if (v) return v.trim();
        if (u.hostname.includes("youtu.be")) {
          const seg = u.pathname.split("/").filter(Boolean)[0];
          if (seg) return seg.trim();
        }
      } catch (_) {}
      const m = s.match(/[?&]v=([a-zA-Z0-9_-]{8,16})/) || s.match(/youtu\.be\/([a-zA-Z0-9_-]{8,16})/);
      return m ? m[1] : "";
    }

    function cleanYtTitleNoise(title) {
      return String(title || "")
        .replace(/\s*[\(\[](?:[^)\]]*\b(?:official|lyric\s*video|visualizer|audio|music\s*video|m\/v|mv|clipe\s*oficial|vídeo\s*oficial|video\s*oficial|stereo\s*-\s*sdr)\b[^)\]]*)[\)\]]/gi, "")
        .replace(/\s{2,}/g, " ")
        .trim();
    }

    function normalizeYtMusicTrack(rawTitle, artistRaw) {
      let title = String(rawTitle || "").trim();
      let artist = String(artistRaw || "").replace(/\s*-\s*Topic$/i, "").trim();

      const isVideoChannel = /vevo$/i.test(artistRaw || "") || /\bofficial\b|\boficial\b/i.test(artistRaw || "");
      if (isVideoChannel) {
        const m = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
        if (m) {
          const candidateArtist = m[1].split(/\s*(?:,|feat\.?|ft\.?)\s*/i)[0].trim();
          const candidateTitle = cleanYtTitleNoise(m[2]);
          if (candidateArtist && candidateTitle) {
            artist = candidateArtist;
            title = candidateTitle;
          }
        } else {
          artist = artist.replace(/VEVO$/i, "").trim();
          title = cleanYtTitleNoise(title);
        }
      }
      return { title, artist };
    }

    function getYtmUploadsMap(yearMusic) {
      let localMap = {};
      try {
        const raw = localStorage.getItem(YTM_UPLOADS_MAP_KEY);
        if (raw) localMap = JSON.parse(raw) || {};
      } catch (_) {}
      const stateMap = (yearMusic && yearMusic.uploadsMap && typeof yearMusic.uploadsMap === "object")
        ? yearMusic.uploadsMap
        : {};
      return Object.assign({}, ytmStaticMapCache || {}, localMap, stateMap);
    }

    function saveYtmUploadsMap(mapObj, yearMusic) {
      try {
        localStorage.setItem(YTM_UPLOADS_MAP_KEY, JSON.stringify(mapObj));
      } catch (_) {}
      if (yearMusic) yearMusic.uploadsMap = Object.assign({}, mapObj);
    }

    async function loadYtmUploadsMapFile() {
      if (ytmStaticMapCache) return ytmStaticMapCache;
      try {
        const res = await fetch("./ytm-uploads-map.json", { cache: "no-store" });
        if (!res.ok) { ytmStaticMapCache = {}; return ytmStaticMapCache; }
        const data = await res.json();
        ytmStaticMapCache = (data && typeof data === "object" && !Array.isArray(data)) ? data : {};
      } catch (_) {
        ytmStaticMapCache = {};
      }
      return ytmStaticMapCache;
    }

    function normalizeMapEntry(val) {
      if (!val) return null;
      if (typeof val === "string") {
        const m = val.match(/^(.+?)\s+[-–—]\s+(.+)$/);
        return m ? { artist: m[1].trim(), title: m[2].trim(), cover: "" } : { artist: "", title: val.trim(), cover: "" };
      }
      if (typeof val === "object") {
        const title = String(val.title || "").trim();
        const artist = String(val.artist || "").trim();
        const cover = String(val.cover || "").trim();
        if (!title && !artist) return null;
        return { title, artist, cover };
      }
      return null;
    }

    function mergeMapIntoMetaMap(metaMap, obj) {
      let added = 0;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return 0;
      Object.entries(obj).forEach(([rawKey, val]) => {
        const vid = extractYtVideoId(rawKey);
        const norm = normalizeMapEntry(val);
        if (!vid || !norm) return;
        metaMap.set(vid, norm);
        added++;
      });
      return added;
    }

    function applyResolvedUploadsToState(y, newEntriesMap) {
      const m = y.music || {};
      const unresolved = Array.isArray(m.unresolvedUploads) ? m.unresolvedUploads : [];
      if (!unresolved.length || !newEntriesMap.size) return 0;

      const topArtists = Array.isArray(m.topArtists) ? m.topArtists.slice() : [];
      const topSongs = Array.isArray(m.topSongs) ? m.topSongs.slice() : [];
      const remaining = [];
      let resolvedCount = 0;

      for (const u of unresolved) {
        const meta = newEntriesMap.get(u.videoId);
        if (!meta || !meta.title) {
          remaining.push(u);
          continue;
        }
        resolvedCount++;
        const title = meta.title;
        const artist = meta.artist || "Artista não informado";
        const cover = safeUrl(meta.cover || "") || null;
        const plays = num(u.plays, 1);
        const minutes = num(u.minutes, plays * 3.5);

        const existingArtist = topArtists.find((a) => String(a.name || "").toLowerCase() === artist.toLowerCase());
        if (existingArtist) {
          existingArtist.plays = num(existingArtist.plays) + plays;
          existingArtist.minutes = Math.round(num(existingArtist.minutes) + minutes);
          if (!existingArtist.cover && cover) existingArtist.cover = cover;
        } else {
          topArtists.push({ name: artist, plays, minutes: Math.round(minutes), genre: "", cover });
          m.ytmArtistsCount = num(m.ytmArtistsCount) + 1;
        }

        const existingSong = topSongs.find(
          (s) => String(s.title || "").toLowerCase() === title.toLowerCase() &&
                 String(s.artist || "").toLowerCase() === artist.toLowerCase()
        );
        if (existingSong) {
          existingSong.plays = num(existingSong.plays) + plays;
          if (!existingSong.cover && cover) existingSong.cover = cover;
        } else {
          topSongs.push({ title, artist, plays, cover });
          m.songsCount = num(m.songsCount) + 1;
        }
      }

      if (resolvedCount > 0) {
        topArtists.sort((a, b) => num(b.plays) - num(a.plays));
        topSongs.sort((a, b) => num(b.plays) - num(a.plays));
        m.topArtists = topArtists.slice(0, 50);
        m.topSongs = topSongs.slice(0, 200);
        m.topArtist = m.topArtists[0]?.name || m.topArtist || "—";
        m.topSong = m.topSongs[0]?.title || m.topSong || "—";
        m.unresolvedUploads = remaining;
        m.ytmUnresolvedPlays = remaining.reduce((acc, item) => acc + num(item.plays), 0);
      }

      return resolvedCount;
    }

    function saveYtmUploadEntry(videoId) {
      const vid = extractYtVideoId(videoId);
      if (!vid) return;
      const titleEl = document.getElementById("ytm_t_" + vid);
      const artistEl = document.getElementById("ytm_a_" + vid);
      const title = (titleEl?.value || "").trim();
      const artist = (artistEl?.value || "").trim() || "Artista não informado";

      if (!title) {
        showToast("Informe o título da música antes de salvar.");
        titleEl?.focus();
        return;
      }

      const y = getYearData();
      y.music = y.music || {};
      const mapObj = getYtmUploadsMap(y.music);
      mapObj[vid] = { title, artist, cover: "" };
      saveYtmUploadsMap(mapObj, y.music);

      const single = new Map([[vid, { title, artist, cover: "" }]]);
      applyResolvedUploadsToState(y, single);

      persistLocalState();
      renderHero();
      renderGrid();
      if (currentDetailCat === "music" && document.getElementById("detailModal")?.classList.contains("open")) {
        document.getElementById("detailBody").innerHTML = buildYtMusicDetailHtml(getYearData().music);
      }
      showToast(`✨ "${title}" (${artist}) salva no mapa!`);
    }
    window.saveYtmUploadEntry = saveYtmUploadEntry;

    function exportYtmUploadsMap() {
      const y = getYearData();
      const mapObj = getYtmUploadsMap(y.music);
      const blob = new Blob([JSON.stringify(mapObj, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "ytm-uploads-map.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`Mapa exportado (${Object.keys(mapObj).length} faixas)!`);
    }
    window.exportYtmUploadsMap = exportYtmUploadsMap;

    function copyYtmPendingIds() {
      const y = getYearData();
      const pending = (y.music && Array.isArray(y.music.unresolvedUploads)) ? y.music.unresolvedUploads : [];
      if (!pending.length) {
        showToast("Nenhuma faixa pendente!");
        return;
      }
      copyText(JSON.stringify(pending.map((u) => u.videoId)), `${pending.length} IDs copiados!`);
    }
    window.copyYtmPendingIds = copyYtmPendingIds;

    function buildYtMusicDetailHtml(m) {
      m = m || {};
      const hasYt = Boolean(m.ytmSyncedAt);
      const topArtists = Array.isArray(m.topArtists) ? m.topArtists.slice(0, 10) : [];
      const topSongs = Array.isArray(m.topSongs) ? m.topSongs.slice(0, 200) : [];
      const monthly = Array.isArray(m.monthlyMinutes) ? m.monthlyMinutes : Array(12).fill(0);
      const pending = Array.isArray(m.unresolvedUploads) ? m.unresolvedUploads : [];
      const mapCount = Object.keys(getYtmUploadsMap(m)).length;

      const uploadBox = `
        <div style="background:var(--bg-glass);padding:12px;border-radius:12px;border:1px solid var(--border-subtle);display:flex;flex-direction:column;gap:8px;">
          <div style="font-size:12px;color:var(--text-secondary);">
            Selecione o <strong>watch-history.json</strong> do Google Takeout e, se tiver, o <strong>.csv</strong> da biblioteca ou um <strong>ytm-uploads-map.json</strong> (pode enviar só o mapa/CSV para atualizar as pendências).
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
            <label class="btn btn-sm btn-primary" style="cursor:pointer;">
              📤 Selecionar arquivos (JSON / CSV)
              <input type="file" class="hidden" accept=".json,.csv,application/json,text/csv" multiple
                     onchange="importYtMusicTakeout(this.files); this.value='';" />
            </label>
            <button type="button" class="btn btn-sm" onclick="exportYtmUploadsMap()">
              ⬇ Exportar mapa (${fmtNum(mapCount)})
            </button>
          </div>
        </div>
      `;

      if (!hasYt) {
        return `
          <div class="steam-detail-grid">
            <div class="steam-detail-tile"><small>Minutos</small><strong>${fmtNum(m.minutes)}m</strong></div>
            <div class="steam-detail-tile"><small>Músicas</small><strong>${fmtNum(m.songsCount)}</strong></div>
            <div class="steam-detail-tile"><small>Artista top</small><strong style="font-size:14px;">${esc(m.topArtist || "—")}</strong></div>
            <div class="steam-detail-tile"><small>Música top</small><strong style="font-size:14px;">${esc(m.topSong || "—")}</strong></div>
          </div>
          ${uploadBox}
        `;
      }

      const monthlyBars = buildMonthlyBarsHtml(monthly.map((v) => Math.round((v || 0) * 60)));

      const artistCards = topArtists.map((a) => `
        <div class="trakt-show-card">
          ${a.cover ? `<img src="${esc(a.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>` : `<div class="trakt-show-poster-empty">🎤</div>`}
          <div class="trakt-show-meta">
            <strong>${esc(a.name)}</strong>
            <span>${fmtNum(a.plays || 0)} plays • ${fmtYtMinutes(a.minutes || 0)}</span>
          </div>
        </div>
      `).join("");

      const songRows = topSongs.map((s, i) => `
        <div class="rank-item steam-game-row">
          <div class="rank-num">${i + 1}</div>
          ${s.cover ? `<img class="rank-cover" src="${esc(s.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>` : `<div class="rank-cover xbox-game-cover-empty">🎵</div>`}
          <div class="rank-main">
            <strong>${esc(s.title || "—")}</strong>
            <span>${esc(s.artist || "")} • ${fmtNum(s.plays || 0)} plays</span>
          </div>
        </div>
      `).join("");

      const pendingBox = pending.length ? `
        <details open style="background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.35);border-radius:12px;padding:12px;">
          <summary style="cursor:pointer;font-size:13px;font-weight:700;color:#fcd34d;display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span>⚠️ Uploads não identificados: ${fmtNum(pending.length)} faixas (${fmtNum(m.ytmUnresolvedPlays || 0)} plays)</span>
          </summary>
          <div style="margin-top:8px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <span class="help-txt">Essas faixas já somam no tempo total e no gráfico mensal, mas não entram no ranking até receberem título e artista.</span>
            <button type="button" class="btn btn-sm" onclick="copyYtmPendingIds()">📋 Copiar IDs</button>
          </div>
          <div class="rank-list" style="margin-top:10px;max-height:320px;overflow-y:auto;padding-right:4px;">
            ${pending.map((u) => `
              <div class="rank-item" style="flex-wrap:wrap;gap:8px;">
                <div style="display:flex;align-items:center;gap:8px;min-width:140px;">
                  <a href="${esc(u.url || ("https://music.youtube.com/watch?v=" + u.videoId))}"
                     target="_blank" rel="noopener noreferrer"
                     class="btn btn-sm" style="text-decoration:none;">↗ Ouvir</a>
                  <span class="mono" style="font-size:11px;color:var(--text-muted);">${esc(u.videoId)} • ${fmtNum(u.plays)}×</span>
                </div>
                <div style="display:flex;gap:6px;flex:1;min-width:260px;flex-wrap:wrap;">
                  <input type="text" id="ytm_t_${esc(u.videoId)}" class="input" style="flex:1;min-width:120px;padding:6px 8px;font-size:12px;" placeholder="Título da música" />
                  <input type="text" id="ytm_a_${esc(u.videoId)}" class="input" style="flex:1;min-width:110px;padding:6px 8px;font-size:12px;" placeholder="Artista" />
                  <button type="button" class="btn btn-sm btn-primary" onclick="saveYtmUploadEntry('${esc(u.videoId)}')">Salvar</button>
                </div>
              </div>
            `).join("")}
          </div>
        </details>
      ` : "";

      return `
        <div class="steam-detail-grid">
          <div class="steam-detail-tile">
            <small>Minutos estimados</small>
            <strong>${fmtYtMinutes(m.minutes)}</strong>
            <span>${fmtNum(m.ytmPlays || 0)} reproduções</span>
          </div>
          <div class="steam-detail-tile">
            <small>Artistas únicos</small>
            <strong>${fmtNum(m.ytmArtistsCount || 0)}</strong>
            <span>${fmtNum(m.songsCount || 0)} músicas identificadas</span>
          </div>
          <div class="steam-detail-tile">
            <small>Artista top</small>
            <strong style="font-size:15px;">${esc(m.topArtist || "—")}</strong>
            <span>${topArtists[0] ? fmtNum(topArtists[0].plays || 0) + " plays" : ""}</span>
          </div>
          <div class="steam-detail-tile">
            <small>Música top</small>
            <strong style="font-size:15px;">${esc(m.topSong || "—")}</strong>
            <span>${topSongs[0] ? fmtNum(topSongs[0].plays || 0) + " plays" : ""}</span>
          </div>
        </div>

        <div>
          <div class="steam-release-legend" style="margin-bottom:4px;">
            <span>ATIVIDADE MENSAL (estimada)</span>
            <span>${pending.length ? `${fmtNum(pending.length)} uploads pendentes` : "YouTube Music"}</span>
          </div>
          ${monthlyBars}
        </div>

        ${pendingBox}

        ${topArtists.length ? `
          <div>
            <div class="card-tag" style="margin-bottom:8px;">🎤 Artistas mais ouvidos</div>
            <div class="trakt-shows-grid">${artistCards}</div>
          </div>
        ` : ""}

        ${topSongs.length ? `
<div>
            <div class="card-tag" style="margin-bottom:8px;">🎵 Top ${topSongs.length} — Músicas mais ouvidas</div>
            <div class="rank-list" style="max-height:520px;overflow-y:auto;padding-right:4px;">
              ${songRows}
            </div>
          </div>
        ` : ""}

        ${uploadBox}
      `;
    }

    function parseYtMusicLibraryCsv(csvText) {
      const map = new Map();
      if (!csvText || typeof csvText !== "string") return map;

      const clean = csvText.replace(/^\uFEFF/, "");
      const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (!lines.length) return map;

      const firstLine = lines[0];
      const sep = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ";" : ",";

      const splitCsvLine = (line) => {
        const cols = [];
        let cur = "";
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
            else inQuotes = !inQuotes;
          } else if (ch === sep && !inQuotes) {
            cols.push(cur.trim());
            cur = "";
          } else {
            cur += ch;
          }
        }
        cols.push(cur.trim());
        return cols;
      };

      const header = splitCsvLine(lines[0]).map((h) => h.toLowerCase().trim());

      const idxVideo = header.findIndex((h) =>
        ["video id", "videoid", "id do vídeo", "id do video", "video url", "song url", "url", "link"].some((c) => h.includes(c))
      );
      const idxTitle = header.findIndex((h) =>
        ["song title", "título da música", "titulo da musica", "title", "título", "titulo"].some((c) => h.includes(c))
      );
      const artistCols = header
        .map((h, i) => ({ h, i }))
        .filter(({ h }) => ["artist name", "nome do artista", "artist", "artista", "banda"].some((c) => h.includes(c)) && !h.includes("album artist"))
        .map(({ i }) => i);

      if (idxVideo === -1 || idxTitle === -1) return map;

      for (let i = 1; i < lines.length; i++) {
        const cols = splitCsvLine(lines[i]);
        const videoId = extractYtVideoId(cols[idxVideo] || "");
        if (!videoId) continue;
        const title = (cols[idxTitle] || "").trim();
        let artist = "";
        for (const idxA of artistCols) {
          if ((cols[idxA] || "").trim()) {
            artist = cols[idxA].trim();
            break;
          }
        }
        if (title || artist) {
          map.set(videoId, { title, artist, cover: "" });
        }
      }

      return map;
    }

    function parseYtMusicHistory(jsonArray, metaMap = new Map(), targetYear = null) {
      const artistsMap = new Map();
      const songsMap = new Map();
      const unresolvedMap = new Map();
      const monthlyMinutes = Array(12).fill(0);
      let totalPlays = 0;
      let unresolvedPlays = 0;
      let skippedOtherYears = 0;
      const yearNum = targetYear != null ? Number(targetYear) : null;

      for (const entry of jsonArray) {
        if (!entry || entry.header !== "YouTube Music") continue;

        const ts = entry.time ? new Date(entry.time) : null;
        if (!ts || isNaN(ts.getTime())) continue;

        if (yearNum && ts.getFullYear() !== yearNum) {
          skippedOtherYears++;
          continue;
        }

        let rawTitle = String(entry.title || "").replace(/^(Watched|Você assistiu a|Você assistiu|Assistiu a)\s+/i, "").trim();
        const artistRaw = (entry.subtitles && entry.subtitles[0] && entry.subtitles[0].name) || "";
        const videoId = extractYtVideoId(entry.titleUrl || entry.url || rawTitle);

        const isUrlTitle = /^https?:\/\//i.test(rawTitle) || /music\.youtube\.com|youtube\.com\/watch/i.test(rawTitle);
        const meta = videoId ? metaMap.get(videoId) : null;

        const monthIdx = ts.getMonth();
        const estMinutes = 3.5;
        monthlyMinutes[monthIdx] += estMinutes;
        totalPlays++;

        let title = rawTitle;
        let artist = artistRaw;
        let cover = (!isUrlTitle && videoId) ? `https://img.youtube.com/vi/${videoId}/mqdefault.jpg` : null;

        if (meta && meta.title) {
          title = meta.title;
          artist = meta.artist || artist.replace(/\s*-\s*Topic$/i, "").trim() || "Artista não informado";
          cover = safeUrl(meta.cover || "") || cover;
        } else if (isUrlTitle || (!artistRaw && !title)) {
          // Upload privado sem metadado: contabiliza no total, mas não polui o ranking
          unresolvedPlays++;
          const uKey = videoId || rawTitle || ("sem_id_" + totalPlays);
          if (!unresolvedMap.has(uKey)) {
            unresolvedMap.set(uKey, {
              videoId: videoId || uKey,
              plays: 0,
              minutes: 0,
              url: entry.titleUrl || (videoId ? `https://music.youtube.com/watch?v=${videoId}` : "")
            });
          }
          const u = unresolvedMap.get(uKey);
          u.plays++;
          u.minutes += estMinutes;
          continue;
        } else {
          const norm = normalizeYtMusicTrack(rawTitle, artistRaw || "Desconhecido");
          title = norm.title || "Música sem título";
          artist = norm.artist || "Desconhecido";
        }

        const aKey = artist.toLowerCase();
        if (!artistsMap.has(aKey)) {
          artistsMap.set(aKey, { name: artist, plays: 0, minutes: 0, cover: null });
        }
        const a = artistsMap.get(aKey);
        a.plays++;
        a.minutes += estMinutes;
        if (!a.cover && cover) a.cover = cover;

        const sKey = `${title.toLowerCase()}|${aKey}`;
        if (!songsMap.has(sKey)) {
          songsMap.set(sKey, { title, artist, plays: 0, cover });
        }
        const s = songsMap.get(sKey);
        s.plays++;
        if (!s.cover && cover) s.cover = cover;
      }

      const topArtists = [...artistsMap.values()].sort((a, b) => b.plays - a.plays);
      const topSongs = [...songsMap.values()].sort((a, b) => b.plays - a.plays);
      const unresolvedUploads = [...unresolvedMap.values()].sort((a, b) => b.plays - a.plays);

      return {
        topArtists,
        topSongs,
        unresolvedUploads,
        unresolvedPlays,
        skippedOtherYears,
        monthlyMinutes,
        totalPlays,
        totalMinutes: Math.round(totalPlays * 3.5),
        songsCount: songsMap.size,
        artistsCount: artistsMap.size
      };
    }

    async function importYtMusicTakeout(fileOrFiles, secondFile = null) {
      let files = [];
      if (fileOrFiles instanceof FileList || Array.isArray(fileOrFiles)) {
        files = Array.from(fileOrFiles);
      } else if (fileOrFiles) {
        files.push(fileOrFiles);
      }
      if (secondFile) files.push(secondFile);

      if (!files.length) {
        showToast("Selecione o watch-history.json, CSV ou ytm-uploads-map.json.");
        return false;
      }

      const year = appState.activeYear;
      if (!appState.years[year]) {
        appState.years[year] = buildDefaultYear2026();
        appState.years[year].profile.tagline = "TEMPORADA " + year;
      }
      const y = appState.years[year];
      y.music = y.music || {};

      await loadYtmUploadsMapFile();
      const persistedMapObj = getYtmUploadsMap(y.music);
      const metaMap = new Map();
      mergeMapIntoMetaMap(metaMap, persistedMapObj);

      const newUpdatesMap = new Map();
      let historyJson = null;

      showToast("Lendo arquivos do YouTube Music…");

      try {
        for (const file of files) {
          const name = String(file.name || "");
          const isCsv = /\.csv$/i.test(name) || (file.type && file.type.includes("csv"));
          const isJson = /\.json$/i.test(name) || (file.type && file.type.includes("json"));

          if (isCsv) {
            const csvText = await file.text();
            const part = parseYtMusicLibraryCsv(csvText);
            part.forEach((val, key) => {
              metaMap.set(key, val);
              newUpdatesMap.set(key, val);
              persistedMapObj[key] = val;
            });
          } else if (isJson) {
            const parsed = JSON.parse(await file.text());
            if (Array.isArray(parsed)) {
              historyJson = parsed;
            } else if (parsed && typeof parsed === "object") {
              mergeMapIntoMetaMap(metaMap, parsed);
              mergeMapIntoMetaMap(newUpdatesMap, parsed);
              Object.entries(parsed).forEach(([k, v]) => {
                const vid = extractYtVideoId(k);
                const norm = normalizeMapEntry(v);
                if (vid && norm) persistedMapObj[vid] = norm;
              });
            }
          }
        }

        // Caso o usuário tenha enviado só o CSV ou só o ytm-uploads-map.json
        if (!historyJson) {
          if (!newUpdatesMap.size) {
            showToast("Nenhum metadado válido encontrado (verifique se o arquivo é CSV com Video ID/URL ou mapa JSON).");
            return false;
          }
          saveYtmUploadsMap(persistedMapObj, y.music);
          const resolvedNow = applyResolvedUploadsToState(y, newUpdatesMap);
          persistLocalState();
          renderHero();
          renderGrid();
          if (currentDetailCat === "music" && document.getElementById("detailModal")?.classList.contains("open")) {
            document.getElementById("detailBody").innerHTML = buildYtMusicDetailHtml(getYearData().music);
          }
          showToast(`✨ Mapa atualizado: ${newUpdatesMap.size} faixas (${resolvedNow} pendências resolvidas agora).`);
          return true;
        }

        saveYtmUploadsMap(persistedMapObj, y.music);
        const agg = parseYtMusicHistory(historyJson, metaMap, year);

        if (!agg.totalPlays) {
          const extra = agg.skippedOtherYears
            ? ` (${fmtNum(agg.skippedOtherYears)} registros de outros anos foram ignorados.)`
            : "";
          showToast(`Nenhuma reprodução do YouTube Music encontrada em ${year}${extra}`, 4500);
          return false;
        }

        y.music.minutes = agg.totalMinutes;
        y.music.songsCount = agg.songsCount;
        y.music.topArtist = agg.topArtists[0] ? agg.topArtists[0].name : "—";
        y.music.topSong = agg.topSongs[0] ? agg.topSongs[0].title : "—";
        y.music.monthlyMinutes = agg.monthlyMinutes;
        y.music.topSongs = agg.topSongs.slice(0, 200);
        y.music.topArtists = agg.topArtists.slice(0, 50).map((a) => ({
          name: a.name,
          minutes: Math.round(a.minutes),
          plays: a.plays,
          genre: "",
          cover: a.cover
        }));
        y.music.unresolvedUploads = agg.unresolvedUploads;
        y.music.ytmUnresolvedPlays = agg.unresolvedPlays;
        y.music.ytmSyncedAt = new Date().toISOString();
        y.music.ytmPlays = agg.totalPlays;
        y.music.ytmArtistsCount = agg.artistsCount;
        y.music.ytmMetaMatched = metaMap.size;

        persistLocalState();
        renderYearSelect();
        renderHero();
        renderGrid();
        if (currentDetailCat === "music" && document.getElementById("detailModal")?.classList.contains("open")) {
          document.getElementById("detailBody").innerHTML = buildYtMusicDetailHtml(getYearData().music);
        }

        const pendingTxt = agg.unresolvedUploads.length
          ? ` • ${agg.unresolvedUploads.length} uploads pendentes`
          : "";
        showToast(`✨ YouTube Music (${year}): ${agg.totalPlays} plays, ${agg.songsCount} músicas e ${agg.artistsCount} artistas${pendingTxt}.`, 4200);
        return true;
      } catch (err) {
        console.error("Erro YT Music:", err);
        showToast("Erro ao importar: " + err.message);
        return false;
      }
    }
    window.importYtMusicTakeout = importYtMusicTakeout;

    const GPHOTOS_WORKER_URL = "https://polaroids-proxy.juuniinhoo-negreiros.workers.dev/";

    const PolaroidAlbum = (() => {
      const ui = {
        favOnly: false,
        retro: false,
        flippedIds: new Set(),
        lbOpen: false,
        lbIndex: 0,
        lbTimer: null
      };

      const _esc = (s) =>
        typeof esc === "function"
          ? esc(s)
          : String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

      function notify(msg, ms) {
        if (typeof showToast === "function") showToast(msg, ms);
        else console.log("[PolaroidAlbum]", msg);
      }

      function isValidAlbumUrl(raw) {
        try {
          const u = new URL(String(raw || "").trim());
          if (u.protocol !== "https:") return false;
          return (
            (u.hostname === "photos.app.goo.gl" && u.pathname.length > 1) ||
            (u.hostname === "photos.google.com" && u.pathname.startsWith("/share/"))
          );
        } catch {
          return false;
        }
      }

      function isValidGpImage(raw) {
        return typeof raw === "string" && /^https:\/\/lh3\.googleusercontent\.com\/pw\/[A-Za-z0-9_-]+$/.test(raw);
      }

      function hashRotation(id, span = 4.2) {
        let h = 0;
        const s = String(id || "");
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
        const pct = ((Math.abs(h) % 100) / 50) - 1; // -1 a +1
        return Number((pct * span).toFixed(1));
      }

      function ensureState() {
        const y = getYearData();
        y.photos = y.photos && typeof y.photos === "object" ? y.photos : {};
        const p = y.photos;
        if (typeof p.albumUrl !== "string") p.albumUrl = "";
        if (typeof p.title !== "string") p.title = "";
        if (!Array.isArray(p.items)) p.items = [];
        if (!Array.isArray(p.hiddenIds)) p.hiddenIds = [];
        if (!Array.isArray(p.coverIds)) p.coverIds = [];
        return p;
      }

      function getVisibleItems(p, applyFavFilter = false) {
        const hidden = new Set(Array.isArray(p.hiddenIds) ? p.hiddenIds : []);
        let list = (Array.isArray(p.items) ? p.items : []).filter((it) => it && isValidGpImage(it.baseUrl) && !hidden.has(it.id));
        if (applyFavFilter) list = list.filter((it) => Boolean(it.favorite));
        return list;
      }

      function pickCoverItems(p) {
        const all = getVisibleItems(p, false);
        if (!all.length) return [];
        const byId = new Map(all.map((it) => [it.id, it]));
        const saved = (p.coverIds || []).map((id) => byId.get(id)).filter(Boolean);
        if (saved.length >= Math.min(6, all.length)) return saved.slice(0, 6);
        const favs = all.filter((it) => it.favorite);
        const pool = favs.length >= 6 ? favs : all;
        return pool.slice(0, 6);
      }

      function refreshAll() {
        if (typeof persistLocalState === "function") persistLocalState();
        if (typeof renderHero === "function") renderHero();
        if (typeof renderGrid === "function") renderGrid();
        const modal = document.getElementById("detailModal");
        if (modal?.classList.contains("open") && typeof currentDetailCat !== "undefined" && currentDetailCat === "photos") {
          document.getElementById("detailBody").innerHTML = buildDetailHtml(ensureState());
        }
      }

      function refreshModalOnly() {
        const modal = document.getElementById("detailModal");
        if (modal?.classList.contains("open") && typeof currentDetailCat !== "undefined" && currentDetailCat === "photos") {
          const body = document.getElementById("detailBody");
          const prevWall = body.querySelector(".gp-wall");
          const scrollTop = prevWall ? prevWall.scrollTop : 0;
          body.innerHTML = buildDetailHtml(ensureState());
          const nextWall = body.querySelector(".gp-wall");
          if (nextWall) nextWall.scrollTop = scrollTop;
        }
      }

      function buildCardContentHtml(rawPhotos) {
        const p = rawPhotos && typeof rawPhotos === "object" ? rawPhotos : {};
        const all = getVisibleItems(p, false);
        const favCount = all.filter((it) => it.favorite).length;
        const cover = pickCoverItems(p);

        if (!cover.length) {
          return `
            <div class="gp-stack">
              <div class="gp-stack-empty">
                <span style="font-size:26px;">📸</span>
                <span>Cole o link do seu álbum no modal</span>
              </div>
            </div>
          `;
        }

        // Ordena para o 3º item ficar por cima da pilha
        const ordered = cover.slice(0, 6);
        const stackHtml = ordered
          .map(
            (it) => `
            <div class="gp-stack-item">
              <img src="${_esc(it.baseUrl)}=w400" alt="" loading="lazy" referrerpolicy="no-referrer"
                   onerror="PolaroidAlbum.onImgError(this, true)" />
              <span>${_esc(it.caption || "")}</span>
            </div>`
          )
          .join("");

        return `
          <div class="gp-stack">${stackHtml}</div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--text-secondary);">
            <span>${all.length} foto(s)${favCount ? ` • ★ ${favCount}` : ""}</span>
            <button type="button" class="btn btn-sm"
                    onclick="event.stopPropagation(); PolaroidAlbum.shuffleCover();">↻ Sortear capa</button>
          </div>
        `;
      }

      function buildDetailHtml(rawPhotos) {
        const p = rawPhotos && typeof rawPhotos === "object" ? rawPhotos : {};
        const all = getVisibleItems(p, false);
        const favCount = all.filter((it) => it.favorite).length;
        const shown = getVisibleItems(p, ui.favOnly);
        const hiddenCount = Array.isArray(p.hiddenIds) ? p.hiddenIds.length : 0;
        const albumHref = isValidAlbumUrl(p.albumUrl) ? p.albumUrl : "";

        const toolbar = `
          <div class="gp-toolbar">
            <div class="gp-url-row">
              <input type="url" id="gpAlbumUrlInput" class="input"
                     value="${_esc(p.albumUrl || "")}"
                     placeholder="https://photos.app.goo.gl/..." />
              <button type="button" class="btn btn-sm btn-primary" onclick="PolaroidAlbum.loadFromInput()">
                ${all.length ? "↻ Atualizar álbum" : "📸 Carregar álbum"}
              </button>
              ${albumHref ? `<a href="${_esc(albumHref)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm" style="text-decoration:none;">↗ Abrir no Photos</a>` : ""}
            </div>
            <div class="help-txt">
              No Google Photos, qualquer pessoa com o link do álbum pode visualizar as fotos — crie um álbum só com o que quiser compartilhar.
            </div>
            ${all.length ? `
              <div class="gp-controls-row">
                <div class="gp-chip-group">
                  <button type="button" class="gp-chip ${!ui.favOnly ? "active" : ""}" onclick="PolaroidAlbum.setFavFilter(false)">
                    Todas (${all.length})
                  </button>
                  <button type="button" class="gp-chip ${ui.favOnly ? "active" : ""}" onclick="PolaroidAlbum.setFavFilter(true)">
                    ★ Favoritas (${favCount})
                  </button>
                  <button type="button" class="gp-chip ${ui.retro ? "active" : ""}" onclick="PolaroidAlbum.toggleRetro()">
                    ${ui.retro ? "🎞 Filme retrô: ON" : "🎞 Filme retrô"}
                  </button>
                </div>
                <div class="gp-chip-group">
                  ${hiddenCount ? `<button type="button" class="gp-chip" onclick="PolaroidAlbum.restoreHidden()">Restaurar ocultas (${hiddenCount})</button>` : ""}
                  ${shown.length ? `<button type="button" class="btn btn-sm" onclick="PolaroidAlbum.startSlideshow()">▶ Slideshow</button>` : ""}
                </div>
              </div>
            ` : ""}
          </div>
        `;

        if (!all.length) {
          return `
            ${toolbar}
            <div style="text-align:center;padding:34px 16px;color:var(--text-muted);font-size:13px;">
              Cole o link de um álbum compartilhado do Google Photos acima para montar seu mural de Polaroids sem copiar nenhuma imagem.
            </div>
          `;
        }

        if (!shown.length) {
          return `
            ${toolbar}
            <div style="text-align:center;padding:28px 16px;color:var(--text-muted);font-size:13px;">
              Nenhuma foto marcada como favorita ainda. Clique na estrela ★ de uma Polaroid para destacá-la.
            </div>
          `;
        }

        const cards = shown
          .map((it) => {
            const rot = Number.isFinite(Number(it.rotation)) ? Number(it.rotation) : hashRotation(it.id);
            const tapeRot = hashRotation(it.id + "_tape", 5);
            const isFlipped = ui.flippedIds.has(it.id);
            const subMeta = [it.date, it.location].filter(Boolean).join(" • ");

            return `
              <div class="gp-polaroid-slot" style="--rot:${rot}deg;--tape-rot:${tapeRot}deg;">
                <div class="gp-tape"></div>
                <div class="gp-polaroid-inner ${isFlipped ? "is-flipped" : ""}" id="gp_inner_${it.id}">
                  <div class="gp-face gp-face-front">
                    <div class="gp-photo-wrap" onclick="PolaroidAlbum.openLightbox('${it.id}')">
                      <img class="gp-photo-img" src="${_esc(it.baseUrl)}=w640" alt="${_esc(it.caption || "Foto")}"
                           loading="lazy" referrerpolicy="no-referrer"
                           onerror="PolaroidAlbum.onImgError(this, false)" />
                      <div class="gp-card-actions" onclick="event.stopPropagation()">
                        <button type="button" class="gp-icon-btn ${it.favorite ? "fav-active" : ""}"
                                title="Favoritar" onclick="PolaroidAlbum.toggleFav('${it.id}')">★</button>
                        <button type="button" class="gp-icon-btn"
                                title="Virar e editar" onclick="PolaroidAlbum.toggleFlip('${it.id}')">↻</button>
                      </div>
                    </div>
                    <div class="gp-caption-bar" onclick="PolaroidAlbum.toggleFlip('${it.id}')" title="Clique para editar legenda e nota">
                      <div class="gp-caption-text">${_esc(it.caption || "Sem legenda")}</div>
                      ${subMeta ? `<div class="gp-caption-sub">${_esc(subMeta)}</div>` : ""}
                    </div>
                  </div>

                  <div class="gp-face gp-face-back">
                    <label><strong>Legenda</strong>
                      <input type="text" class="gp-back-input" id="gp_cap_${it.id}" value="${_esc(it.caption || "")}" placeholder="Ex.: Tarde inesquecível" />
                    </label>
                    <div style="display:flex;gap:6px;">
                      <label style="flex:1;"><strong>Data</strong>
                        <input type="text" class="gp-back-input" id="gp_date_${it.id}" value="${_esc(it.date || "")}" placeholder="14/07/2026" />
                      </label>
                      <label style="flex:1;"><strong>Local</strong>
                        <input type="text" class="gp-back-input" id="gp_loc_${it.id}" value="${_esc(it.location || "")}" placeholder="Opcional" />
                      </label>
                    </div>
                    <label style="flex:1;display:flex;flex-direction:column;gap:2px;"><strong>História / Nota</strong>
                      <textarea class="gp-back-textarea" id="gp_note_${it.id}" placeholder="O que tornou esse momento especial?">${_esc(it.note || "")}</textarea>
                    </label>
                    <div class="gp-back-row">
                      <button type="button" class="gp-back-btn danger" onclick="PolaroidAlbum.hidePhoto('${it.id}')">Ocultar</button>
                      <div style="display:flex;gap:5px;">
                        <button type="button" class="gp-back-btn" onclick="PolaroidAlbum.toggleFlip('${it.id}')">Voltar</button>
                        <button type="button" class="gp-back-btn primary" onclick="PolaroidAlbum.saveMeta('${it.id}')">Salvar</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            `;
          })
          .join("");

        return `
          ${toolbar}
          <div class="gp-wall ${ui.retro ? "gp-retro-on" : ""}">${cards}</div>
        `;
      }

      async function loadFromInput() {
        const input = document.getElementById("gpAlbumUrlInput");
        const albumUrl = (input?.value || "").trim();

        if (!GPHOTOS_WORKER_URL || GPHOTOS_WORKER_URL.includes("NOME-DO-WORKER")) {
          notify("Configure a constante GPHOTOS_WORKER_URL com a URL do seu Cloudflare Worker.", 4200);
          return;
        }
        if (!isValidAlbumUrl(albumUrl)) {
          notify("Cole um link válido de álbum do Google Photos (photos.app.goo.gl ou photos.google.com/share/).", 3800);
          input?.focus();
          return;
        }

        notify("Buscando fotos do álbum…");

        try {
          const res = await fetch(`${GPHOTOS_WORKER_URL.replace(/\/+$/, "")}?url=${encodeURIComponent(albumUrl)}`);
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(data.error || `HTTP ${res.status}`);
          }
          if (!Array.isArray(data.photos) || !data.photos.length) {
            throw new Error(data.warning || "Nenhuma foto encontrada nesse álbum.");
          }

          const p = ensureState();
          const sameAlbum = p.albumUrl === albumUrl;
          const prevById = new Map((p.items || []).map((it) => [it.id, it]));

          p.albumUrl = albumUrl;
          p.title = data.title || p.title || "Memórias do Ano";
          p.syncedAt = new Date().toISOString();
          if (!sameAlbum) {
            p.hiddenIds = [];
            p.coverIds = [];
            ui.flippedIds.clear();
          }

          p.items = data.photos
            .filter((ph) => isValidGpImage(ph.baseUrl))
            .map((ph) => {
              const prev = prevById.get(ph.id);
              return {
                id: ph.id,
                baseUrl: ph.baseUrl,
                caption: prev?.caption || "",
                date: prev?.date || "",
                location: prev?.location || "",
                note: prev?.note || "",
                favorite: Boolean(prev?.favorite),
                rotation: Number.isFinite(Number(prev?.rotation)) ? Number(prev.rotation) : hashRotation(ph.id)
              };
            });

          p.count = getVisibleItems(p, false).length;
          refreshAll();
          notify(`✨ ${p.count} Polaroids carregadas de "${p.title}"!`, 3800);
        } catch (err) {
          console.error("Erro Google Photos:", err);
          notify("Erro ao carregar álbum: " + err.message, 4500);
        }
      }

      function shuffleCover() {
        const p = ensureState();
        const all = getVisibleItems(p, false);
        if (all.length <= 1) return;
        const favs = all.filter((it) => it.favorite);
        const pool = (favs.length >= 6 ? favs : all).slice();
        for (let i = pool.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [pool[i], pool[j]] = [pool[j], pool[i]];
        }
        p.coverIds = pool.slice(0, 6).map((it) => it.id);
        refreshAll();
        notify("Capa sorteada!");
      }

      function toggleFav(id) {
        const p = ensureState();
        const item = p.items.find((it) => it.id === id);
        if (!item) return;
        item.favorite = !item.favorite;
        if (typeof persistLocalState === "function") persistLocalState();
        if (typeof renderGrid === "function") renderGrid();
        refreshModalOnly();
        if (ui.lbOpen) renderLightbox();
      }

      function toggleFlip(id) {
        if (ui.flippedIds.has(id)) ui.flippedIds.delete(id);
        else ui.flippedIds.add(id);
        const el = document.getElementById("gp_inner_" + id);
        if (el) el.classList.toggle("is-flipped", ui.flippedIds.has(id));
      }

      function saveMeta(id) {
        const p = ensureState();
        const item = p.items.find((it) => it.id === id);
        if (!item) return;
        item.caption = (document.getElementById("gp_cap_" + id)?.value || "").trim();
        item.date = (document.getElementById("gp_date_" + id)?.value || "").trim();
        item.location = (document.getElementById("gp_loc_" + id)?.value || "").trim();
        item.note = (document.getElementById("gp_note_" + id)?.value || "").trim();
        ui.flippedIds.delete(id);
        refreshAll();
        notify("Polaroid salva!");
      }

      function hidePhoto(id) {
        const p = ensureState();
        if (!p.hiddenIds.includes(id)) p.hiddenIds.push(id);
        p.coverIds = p.coverIds.filter((c) => c !== id);
        p.count = getVisibleItems(p, false).length;
        ui.flippedIds.delete(id);
        refreshAll();
        notify("Foto ocultada do mural (você pode restaurar acima).");
      }

      function restoreHidden() {
        const p = ensureState();
        p.hiddenIds = [];
        p.count = getVisibleItems(p, false).length;
        refreshAll();
        notify("Fotos ocultas restauradas!");
      }

      function setFavFilter(flag) {
        ui.favOnly = Boolean(flag);
        refreshModalOnly();
      }

      function toggleRetro() {
        ui.retro = !ui.retro;
        refreshModalOnly();
        if (ui.lbOpen) renderLightbox();
      }

      function onImgError(img, compact) {
        img.onerror = null;
        const msg = compact ? "↻ Atualizar" : "Link expirado — clique em ↻ Atualizar álbum";
        img.outerHTML = `<div class="gp-photo-error">${msg}</div>`;
      }

      function ensureLightboxEl() {
        let el = document.getElementById("gpLightbox");
        if (el) return el;
        el = document.createElement("div");
        el.id = "gpLightbox";
        el.className = "gp-lightbox";
        el.addEventListener("click", (e) => {
          if (e.target === el) closeLightbox();
        });
        document.body.appendChild(el);

        document.addEventListener("keydown", (e) => {
          if (!ui.lbOpen) return;
          if (e.key === "Escape") closeLightbox();
          else if (e.key === "ArrowLeft") stepLightbox(-1);
          else if (e.key === "ArrowRight") stepLightbox(1);
        });
        return el;
      }

      function renderLightbox() {
        const el = ensureLightboxEl();
        const list = getVisibleItems(ensureState(), ui.favOnly);
        if (!list.length) {
          closeLightbox();
          return;
        }
        ui.lbIndex = ((ui.lbIndex % list.length) + list.length) % list.length;
        const it = list[ui.lbIndex];
        const meta = [it.date, it.location].filter(Boolean).join(" • ");

        el.innerHTML = `
          <button type="button" class="gp-lb-nav prev" onclick="PolaroidAlbum.stepLightbox(-1)">‹</button>
          <div class="gp-lb-stage ${ui.retro ? "gp-retro-on" : ""}">
            <div class="gp-lb-frame">
              <div class="gp-photo-wrap" style="cursor:default;background:transparent;">
                <img class="gp-photo-img" src="${_esc(it.baseUrl)}=w1600" alt="${_esc(it.caption || "Foto")}"
                     referrerpolicy="no-referrer" onerror="PolaroidAlbum.onImgError(this, false)" />
              </div>
              <div class="gp-lb-meta">
                <strong>${_esc(it.caption || "Memória " + (ui.lbIndex + 1))}</strong>
                <span>${_esc([meta, it.note].filter(Boolean).join(" — ") || `${ui.lbIndex + 1} de ${list.length}`)}</span>
              </div>
            </div>
            <div class="gp-lb-controls">
              <button type="button" class="btn btn-sm" onclick="PolaroidAlbum.toggleFav('${it.id}')">
                ${it.favorite ? "★ Favorita" : "☆ Favoritar"}
              </button>
              <button type="button" class="btn btn-sm" onclick="PolaroidAlbum.toggleRetro()">
                ${ui.retro ? "🎞 Retrô: ON" : "🎞 Retrô"}
              </button>
              <button type="button" class="btn btn-sm" onclick="PolaroidAlbum.toggleSlideshow()">
                ${ui.lbTimer ? "⏸ Pausar" : "▶ Slideshow"}
              </button>
              <button type="button" class="btn btn-sm" onclick="PolaroidAlbum.closeLightbox()">✕ Fechar</button>
            </div>
          </div>
          <button type="button" class="gp-lb-nav next" onclick="PolaroidAlbum.stepLightbox(1)">›</button>
        `;
      }

      function openLightbox(id) {
        const list = getVisibleItems(ensureState(), ui.favOnly);
        const idx = list.findIndex((it) => it.id === id);
        if (idx === -1) return;
        ui.lbIndex = idx;
        ui.lbOpen = true;
        ensureLightboxEl().classList.add("open");
        renderLightbox();
      }

      function stepLightbox(delta) {
        ui.lbIndex += delta;
        renderLightbox();
      }

      function stopSlideshow() {
        if (ui.lbTimer) {
          clearInterval(ui.lbTimer);
          ui.lbTimer = null;
        }
      }

      function toggleSlideshow() {
        if (ui.lbTimer) stopSlideshow();
        else ui.lbTimer = setInterval(() => stepLightbox(1), 4000);
        renderLightbox();
      }

      function startSlideshow() {
        const list = getVisibleItems(ensureState(), ui.favOnly);
        if (!list.length) return;
        openLightbox(list[0].id);
        if (!ui.lbTimer) {
          ui.lbTimer = setInterval(() => stepLightbox(1), 4000);
          renderLightbox();
        }
      }

      function closeLightbox() {
        stopSlideshow();
        ui.lbOpen = false;
        const el = document.getElementById("gpLightbox");
        if (el) el.classList.remove("open");
      }

      return {
        buildCardContentHtml,
        buildDetailHtml,
        loadFromInput,
        shuffleCover,
        toggleFav,
        toggleFlip,
        saveMeta,
        hidePhoto,
        restoreHidden,
        setFavFilter,
        toggleRetro,
        onImgError,
        openLightbox,
        stepLightbox,
        startSlideshow,
        toggleSlideshow,
        closeLightbox
      };
    })();
    window.PolaroidAlbum = PolaroidAlbum;

    const MAL_WORKER_URL = "https://mal-year-proxy.juuniinhoo-negreiros.workers.dev/";
    const MAL_CACHE_KEY = "nexus_mal_full_cache_v1";

    const MalTracker = (() => {
      const ui = {
        tab: "anime",          // "anime" | "manga" | "summary" | "pin"
        pinKind: "anime",      // "anime" | "manga"
        pinScope: "undated",   // "undated" | "all"
        pinQuery: ""
      };

      let memoryCache = null;

      const STATUS_LABELS = {
        watching: "Assistindo",
        reading: "Lendo",
        completed: "Concluído",
        on_hold: "Em pausa",
        dropped: "Dropado",
        plan_to_watch: "Planejado",
        plan_to_read: "Planejado"
      };

      const _esc = (s) => esc(String(s ?? ""));
      const _num = (v) => Number(v) || 0;

      function safeMalPic(url) {
        const s = String(url || "").trim();
        return /^https:\/\/cdn\.myanimelist\.net\//.test(s) ? s : "";
      }

      function extractUsername(raw) {
        const s = String(raw || "").trim();
        if (!s) return "";
        if (/^[A-Za-z0-9_-]{2,30}$/.test(s)) return s;
        try {
          const u = new URL(s.startsWith("http") ? s : "https://" + s);
          if (u.hostname.endsWith("myanimelist.net")) {
            const m = u.pathname.match(/^\/(?:profile|animelist|mangalist)\/([^/?#]+)/i);
            if (m) return decodeURIComponent(m[1]).trim();
          }
        } catch (_) {}
        return "";
      }

      function extractYear(dateStr) {
        const m = String(dateStr || "").match(/^(\d{4})/);
        return m ? Number(m[1]) : 0;
      }

      function getActiveYear() {
        return Number((typeof appState !== "undefined" && appState.activeYear) || new Date().getFullYear());
      }

      function readFullCache(username) {
        const want = String(username || "").toLowerCase();
        if (memoryCache && (!want || String(memoryCache.username || "").toLowerCase() === want)) {
          return memoryCache;
        }
        try {
          const raw = localStorage.getItem(MAL_CACHE_KEY);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (parsed && (!want || String(parsed.username || "").toLowerCase() === want)) {
            memoryCache = parsed;
            return parsed;
          }
        } catch (_) {}
        return null;
      }

      function writeFullCache(data) {
        memoryCache = data;
        try {
          localStorage.setItem(MAL_CACHE_KEY, JSON.stringify(data));
        } catch (_) {
          // Se o perfil for gigante e estourar cota, mantém apenas em memória na sessão
        }
      }

      function ensureState() {
        const y = getYearData();
        y.mal = y.mal && typeof y.mal === "object" ? y.mal : {};
        const m = y.mal;
        if (typeof m.username !== "string") m.username = "";
        if (typeof m.profileUrl !== "string") m.profileUrl = "";
        if (!Array.isArray(m.anime)) m.anime = [];
        if (!Array.isArray(m.manga)) m.manga = [];
        if (!Array.isArray(m.pinnedAnimeIds)) m.pinnedAnimeIds = [];
        if (!Array.isArray(m.pinnedMangaIds)) m.pinnedMangaIds = [];
        if (!Array.isArray(m.warnings)) m.warnings = [];
        return m;
      }

      function classifyForYear(item, year, pinnedSet) {
        if (pinnedSet.has(_num(item.id))) return "pinned";
        if (extractYear(item.finishDate) === year) return "finished";
        if (extractYear(item.startDate) === year) return "started";
        return "other";
      }

      function sortItems(list, pinnedSet) {
        return list.slice().sort((a, b) => {
          const pa = pinnedSet.has(_num(a.id)) ? 1 : 0;
          const pb = pinnedSet.has(_num(b.id)) ? 1 : 0;
          if (pa !== pb) return pb - pa;
          if (_num(b.score) !== _num(a.score)) return _num(b.score) - _num(a.score);
          const da = a.finishDate || a.startDate || a.updatedAt || "";
          const db = b.finishDate || b.startDate || b.updatedAt || "";
          if (db !== da) return db.localeCompare(da);
          return String(a.title || "").localeCompare(String(b.title || ""));
        });
      }

      function rebuildYearArrays(m, sourceData, year) {
        const pinnedAnime = new Set(m.pinnedAnimeIds.map(_num));
        const pinnedManga = new Set(m.pinnedMangaIds.map(_num));

        const filterAndMap = (arr, kind, pinnedSet) => {
          const kept = [];
          for (const it of arr) {
            const reason = classifyForYear(it, year, pinnedSet);
            if (reason !== "other") {
              kept.push({ ...it, yearReason: reason });
            }
          }
          return sortItems(kept, pinnedSet);
        };

        m.anime = filterAndMap(Array.isArray(sourceData.anime) ? sourceData.anime : [], "anime", pinnedAnime);
        m.manga = filterAndMap(Array.isArray(sourceData.manga) ? sourceData.manga : [], "manga", pinnedManga);
        m.totalProfileAnime = Array.isArray(sourceData.anime) ? sourceData.anime.length : 0;
        m.totalProfileManga = Array.isArray(sourceData.manga) ? sourceData.manga.length : 0;
      }

      function computeStats(items) {
        const list = Array.isArray(items) ? items : [];
        const completed = list.filter((it) => it.status === "completed").length;
        const progressSum = list.reduce((acc, it) => acc + _num(it.progress), 0);
        const scored = list.filter((it) => _num(it.score) > 0);
        const avgScore = scored.length
          ? scored.reduce((acc, it) => acc + _num(it.score), 0) / scored.length
          : 0;
        const byStatus = {};
        for (const it of list) {
          const st = it.status || "other";
          byStatus[st] = (byStatus[st] || 0) + 1;
        }
        return {
          total: list.length,
          completed,
          progressSum,
          avgScore,
          scoredCount: scored.length,
          byStatus,
          topRated: scored.slice().sort((a, b) => _num(b.score) - _num(a.score))[0] || list[0] || null
        };
      }

      function getTopGenres(anime, manga, limit = 8) {
        const counts = new Map();
        for (const it of [...(anime || []), ...(manga || [])]) {
          for (const g of (Array.isArray(it.genres) ? it.genres : [])) {
            counts.set(g, (counts.get(g) || 0) + 1);
          }
        }
        return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
      }

      function formatBadge(it, year, isPinned) {
        if (isPinned) return `<span class="mal-badge mal-badge-pin">📌 Fixado em ${year}</span>`;
        if (extractYear(it.finishDate) === year) {
          return `<span class="mal-badge mal-badge-done">Concluído (${_esc(it.finishDate)})</span>`;
        }
        if (extractYear(it.startDate) === year) {
          return `<span class="mal-badge">Iniciado (${_esc(it.startDate)})</span>`;
        }
        if (!it.startDate && !it.finishDate) {
          return `<span class="mal-badge">Sem data</span>`;
        }
        return `<span class="mal-badge">${_esc(it.finishDate || it.startDate)}</span>`;
      }

      function isMalModalOpen() {
        const modal = document.getElementById("detailModal");
        return modal?.classList.contains("open") && ["anime", "manga", "mal"].includes(currentDetailCat);
      }

      function refreshAll(modalOnly = false) {
        persistLocalState();
        renderHero();
        renderGrid();
        if (isMalModalOpen()) {
          const body = document.getElementById("detailBody");
          body.innerHTML = buildDetailHtml(ensureState());
        }
      }

      function buildHalfHtml(kind, items, stats) {
        const isAnime = kind === "anime";
        const label = isAnime ? "🎬 Animes" : "📚 Mangás";
        const unit = isAnime ? "ep." : "cap.";
        const top3 = items.slice(0, 3);
        const covers = top3.length
          ? `<div class="mal-covers-row">
              ${top3.map((it) => {
                const pic = safeMalPic(it.picture);
                return `
                  <div class="mal-cover-mini" title="${_esc(it.title)}">
                    ${pic ? `<img src="${_esc(pic)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ""}
                    ${_num(it.score) > 0 ? `<span class="mal-cover-score">★ ${_num(it.score)}</span>` : ""}
                  </div>`;
              }).join("")}
            </div>`
          : `<div class="mal-empty-box">Sem registros no ano</div>`;

        return `
          <div class="mal-half ${isAnime ? "mal-half-anime" : "mal-half-manga"}">
            <div class="mal-half-head">
              <span class="mal-half-label">${label}</span>
              <span class="mal-half-count">${stats.total}</span>
            </div>
            <div class="mal-half-meta">
              ${stats.completed} concl. • ${fmtNum(stats.progressSum)} ${unit}${stats.avgScore ? ` • ★ ${stats.avgScore.toFixed(1)}` : ""}
            </div>
            ${covers}
          </div>
        `;
      }

      function buildCardContentHtml(rawMal) {
        const m = rawMal && typeof rawMal === "object" ? rawMal : {};
        const anime = Array.isArray(m.anime) ? m.anime : [];
        const manga = Array.isArray(m.manga) ? m.manga : [];
        const aStats = computeStats(anime);
        const mStats = computeStats(manga);
        const pinnedCount = (m.pinnedAnimeIds?.length || 0) + (m.pinnedMangaIds?.length || 0);

        const statusLine = m.username
          ? `@${_esc(m.username)} • ${aStats.total + mStats.total} obra(s) em ${getActiveYear()}${pinnedCount ? ` • 📌 ${pinnedCount}` : ""}`
          : "Conecte seu perfil do MyAnimeList no modal";

        return `
          <div class="mal-split">
            ${buildHalfHtml("anime", anime, aStats)}
            ${buildHalfHtml("manga", manga, mStats)}
          </div>
          <div style="font-size:11px;color:var(--text-muted);text-align:center;">${statusLine}</div>
        `;
      }

      function renderItemRow(it, kind, year, pinnedSet) {
        const isAnime = kind === "anime";
        const id = _num(it.id);
        const isPinned = pinnedSet.has(id);
        const pic = safeMalPic(it.picture);
        const url = `https://myanimelist.net/${isAnime ? "anime" : "manga"}/${id}`;
        const unit = isAnime ? "ep." : "cap.";
        const progText = it.total ? `${_num(it.progress)}/${_num(it.total)} ${unit}` : `${_num(it.progress)} ${unit}`;
        const statusLabel = STATUS_LABELS[it.status] || it.status || "";

        return `
          <div class="mal-item-row">
            ${pic
              ? `<img class="mal-item-thumb" src="${_esc(pic)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'" />`
              : `<div class="mal-item-thumb"></div>`}
            <div class="mal-item-main">
              <a class="mal-item-title" href="${url}" target="_blank" rel="noopener noreferrer">${_esc(it.title)}</a>
              <div class="mal-item-sub">
                ${statusLabel ? `<span class="mal-badge">${_esc(statusLabel)}</span>` : ""}
                <span>${progText}</span>
                ${formatBadge(it, year, isPinned)}
              </div>
            </div>
            <div class="mal-item-right">
              <span class="mal-score-pill">${_num(it.score) > 0 ? `★ ${_num(it.score)}` : "—"}</span>
              <button type="button" class="btn btn-sm ${isPinned ? "btn-primary" : ""}"
                      onclick="MalTracker.togglePin('${kind}', ${id})">
                ${isPinned ? "📌 Fixado" : "📌 Fixar"}
              </button>
            </div>
          </div>
        `;
      }

      function buildPinResultsHtml(m) {
        const year = getActiveYear();
        const cache = readFullCache(m.username);
        if (!cache) {
          return `
            <div style="text-align:center;padding:24px;color:var(--text-muted);font-size:12px;">
              Clique em <strong>↻ Atualizar</strong> acima para carregar a lista completa do perfil neste navegador e pesquisar obras sem data.
            </div>
          `;
        }

        const kind = ui.pinKind;
        const all = Array.isArray(cache[kind]) ? cache[kind] : [];
        const pinnedSet = new Set((kind === "anime" ? m.pinnedAnimeIds : m.pinnedMangaIds).map(_num));
        const q = ui.pinQuery.trim().toLowerCase();

        let filtered = all.filter((it) => {
          if (ui.pinScope === "undated" && (it.startDate || it.finishDate)) return false;
          if (q && !String(it.title || "").toLowerCase().includes(q)) return false;
          return true;
        });

        filtered = sortItems(filtered, pinnedSet);
        const shown = filtered;

        if (!shown.length) {
          return `
            <div style="text-align:center;padding:24px;color:var(--text-muted);font-size:12px;">
              Nenhuma obra encontrada nesse filtro${q ? ` para "${_esc(q)}"` : ""}.
            </div>
      `;
    }

    return shown.map((it) => renderItemRow(it, kind, year, pinnedSet)).join("");
  }
      function buildDetailHtml(rawMal) {
        const m = rawMal && typeof rawMal === "object" ? rawMal : {};
        const year = getActiveYear();
        const anime = Array.isArray(m.anime) ? m.anime : [];
        const manga = Array.isArray(m.manga) ? m.manga : [];
        const pinnedAnime = new Set((m.pinnedAnimeIds || []).map(_num));
        const pinnedManga = new Set((m.pinnedMangaIds || []).map(_num));
        const aStats = computeStats(anime);
        const mStats = computeStats(manga);
        const genres = getTopGenres(anime, manga);
        const cache = readFullCache(m.username);
        const undatedAnimeCount = cache ? (cache.anime || []).filter((it) => !it.startDate && !it.finishDate).length : 0;
        const undatedMangaCount = cache ? (cache.manga || []).filter((it) => !it.startDate && !it.finishDate).length : 0;

        const toolbar = `
          <div class="mal-toolbar">
            <div class="mal-url-row">
              <input type="text" id="malProfileInput" class="input"
                     value="${_esc(m.profileUrl || m.username || "")}"
                     placeholder="https://myanimelist.net/profile/seu_usuario ou usuário" />
              <button type="button" class="btn btn-sm btn-primary" onclick="MalTracker.loadFromInput()">
                ${m.username ? "↻ Atualizar" : "Carregar perfil"}
              </button>
              ${m.username ? `<a href="https://myanimelist.net/profile/${encodeURIComponent(m.username)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm" style="text-decoration:none;">↗ Perfil</a>` : ""}
            </div>
            <div class="help-txt">
              As listas de anime e mangá precisam estar públicas no MyAnimeList. Apenas obras com data em ${year} ou fixadas manualmente entram na retrospectiva.
            </div>
            ${Array.isArray(m.warnings) && m.warnings.length ? `<div style="font-size:12px;color:#fcd34d;">⚠️ ${_esc(m.warnings.join(" "))}</div>` : ""}
          </div>
        `;

        if (!m.username) {
          return `
            ${toolbar}
            <div style="text-align:center;padding:34px 16px;color:var(--text-muted);font-size:13px;">
              Informe o link do seu perfil (ex.: <code>https://myanimelist.net/profile/rjnegreiros</code>) ou apenas o nome de usuário para importar animes e mangás.
            </div>
          `;
        }

        const summaryTiles = `
          <div class="steam-detail-grid">
            <div class="steam-detail-tile">
              <small>Animes em ${year}</small>
              <strong>${aStats.total}</strong>
              <span>${aStats.completed} concluídos</span>
            </div>
            <div class="steam-detail-tile">
              <small>Episódios</small>
              <strong>${fmtNum(aStats.progressSum)}</strong>
              <span>${aStats.avgScore ? `Média ★ ${aStats.avgScore.toFixed(1)}` : "Sem notas"}</span>
            </div>
            <div class="steam-detail-tile">
              <small>Mangás em ${year}</small>
              <strong>${mStats.total}</strong>
              <span>${mStats.completed} concluídos</span>
            </div>
            <div class="steam-detail-tile">
              <small>Capítulos</small>
              <strong>${fmtNum(mStats.progressSum)}</strong>
              <span>${mStats.avgScore ? `Média ★ ${mStats.avgScore.toFixed(1)}` : "Sem notas"}</span>
            </div>
          </div>
        `;

        const tabs = `
          <div class="mal-tabs">
            <button type="button" class="mal-tab ${ui.tab === "anime" ? "active" : ""}" onclick="MalTracker.setTab('anime')">
              🎬 Animes (${aStats.total})
            </button>
            <button type="button" class="mal-tab ${ui.tab === "manga" ? "active" : ""}" onclick="MalTracker.setTab('manga')">
              📚 Mangás (${mStats.total})
            </button>
            <button type="button" class="mal-tab ${ui.tab === "summary" ? "active" : ""}" onclick="MalTracker.setTab('summary')">
              📊 Resumo
            </button>
            <button type="button" class="mal-tab ${ui.tab === "pin" ? "active" : ""}" onclick="MalTracker.setTab('pin')">
              📌 Sem data / Fixar${cache ? ` (${undatedAnimeCount + undatedMangaCount})` : ""}
            </button>
          </div>
        `;

        let tabBody = "";
        if (ui.tab === "anime" || ui.tab === "manga") {
          const list = ui.tab === "anime" ? anime : manga;
          const pinnedSet = ui.tab === "anime" ? pinnedAnime : pinnedManga;
          if (!list.length) {
            tabBody = `
              <div style="text-align:center;padding:24px;color:var(--text-muted);font-size:13px;">
                Nenhuma obra de ${ui.tab === "anime" ? "anime" : "mangá"} com data em ${year} ou fixada ainda.<br/>
                Use a aba <strong>📌 Sem data / Fixar</strong> para escolher seus destaques manualmente.
              </div>
            `;
          } else {
            tabBody = `
              <div class="rank-list" style="max-height:420px;overflow-y:auto;padding-right:4px;display:flex;flex-direction:column;gap:8px;">
                ${list.map((it) => renderItemRow(it, ui.tab, year, pinnedSet)).join("")}
              </div>
            `;
          }
        } else if (ui.tab === "summary") {
          const highlightCard = (label, it, kind) => {
            if (!it) return "";
            const pic = safeMalPic(it.picture);
            return `
              <div class="mal-highlight-card">
                ${pic ? `<img class="mal-item-thumb" src="${_esc(pic)}" alt="" referrerpolicy="no-referrer" />` : `<div class="mal-item-thumb"></div>`}
                <div style="display:flex;flex-direction:column;gap:3px;min-width:0;">
                  <small style="font-size:10px;text-transform:uppercase;color:var(--text-muted);">${label}</small>
                  <strong style="font-size:14px;">${_esc(it.title)}</strong>
                  <span style="font-size:12px;color:#fbbf24;">${_num(it.score) > 0 ? `★ ${_num(it.score)}/10` : "Sem nota"}</span>
                  <span style="font-size:11px;color:var(--text-muted);">${_esc(STATUS_LABELS[it.status] || "")}</span>
                </div>
              </div>
            `;
          };

          tabBody = `
            <div class="mal-highlights">
              ${highlightCard("Destaque Anime", aStats.topRated, "anime")}
              ${highlightCard("Destaque Mangá", mStats.topRated, "manga")}
            </div>
            ${genres.length ? `
              <div>
                <div class="card-tag" style="margin-bottom:6px;">Gêneros mais presentes em ${year}</div>
                <div class="mal-genres">
                  ${genres.map(([g, c]) => `<span class="mal-genre-pill">${_esc(g)} • ${c}</span>`).join("")}
                </div>
              </div>
            ` : ""}
            <div class="help-txt">
              Perfil lido em ${_esc(m.syncedAt ? new Date(m.syncedAt).toLocaleString("pt-BR") : "—")}.
              ${m.totalProfileAnime != null ? ` Total na conta: ${m.totalProfileAnime} animes e ${m.totalProfileManga} mangás.` : ""}
            </div>
          `;
        } else {
          tabBody = `
            <div style="display:flex;flex-direction:column;gap:8px;">
              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                <button type="button" class="mal-tab ${ui.pinKind === "anime" ? "active" : ""}" onclick="MalTracker.setPinFilter('kind','anime')">Animes</button>
                <button type="button" class="mal-tab ${ui.pinKind === "manga" ? "active" : ""}" onclick="MalTracker.setPinFilter('kind','manga')">Mangás</button>
                <button type="button" class="mal-tab ${ui.pinScope === "undated" ? "active" : ""}" onclick="MalTracker.setPinFilter('scope','undated')">Sem data</button>
                <button type="button" class="mal-tab ${ui.pinScope === "all" ? "active" : ""}" onclick="MalTracker.setPinFilter('scope','all')">Todo o perfil</button>
                <input type="search" class="input" style="flex:1;min-width:170px;padding:6px 10px;font-size:12px;"
                       value="${_esc(ui.pinQuery)}"
                       placeholder="Buscar título..."
                       oninput="MalTracker.onPinSearch(this.value)" />
              </div>
              <div id="malPinResults" style="max-height:380px;overflow-y:auto;padding-right:4px;display:flex;flex-direction:column;gap:8px;">
                ${buildPinResultsHtml(m)}
              </div>
            </div>
          `;
        }

        return `${toolbar}${summaryTiles}${tabs}${tabBody}`;
      }

      async function loadFromInput() {
        const input = document.getElementById("malProfileInput");
        const username = extractUsername(input?.value || "");

        if (!MAL_WORKER_URL || MAL_WORKER_URL.includes("SEU-WORKER")) {
          showToast("Configure MAL_WORKER_URL com a URL do seu Cloudflare Worker.", 4200);
          return;
        }
        if (!username) {
          showToast("Informe um nome de usuário ou link válido do MyAnimeList.", 3800);
          input?.focus();
          return;
        }

        showToast(`Carregando listas de ${username} no MyAnimeList…`);

        try {
          const res = await fetch(`${MAL_WORKER_URL.replace(/\/+$/, "")}?user=${encodeURIComponent(username)}`);
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

          const m = ensureState();
          const sameUser = m.username.toLowerCase() === String(data.username || username).toLowerCase();
          if (!sameUser) {
            m.pinnedAnimeIds = [];
            m.pinnedMangaIds = [];
          }

          m.username = data.username || username;
          m.profileUrl = data.profileUrl || `https://myanimelist.net/profile/${encodeURIComponent(m.username)}`;
          m.syncedAt = new Date().toISOString();
          m.warnings = Array.isArray(data.warnings) ? data.warnings : [];

          writeFullCache({
            username: m.username,
            anime: Array.isArray(data.anime) ? data.anime : [],
            manga: Array.isArray(data.manga) ? data.manga : []
          });

          const year = getActiveYear();
          rebuildYearArrays(m, data, year);

          if (m.anime.length === 0 && m.manga.length === 0) {
            ui.tab = "pin";
          }

          refreshAll();
          showToast(`✨ MAL (@${m.username}): ${m.anime.length} anime(s) e ${m.manga.length} mangá(s) em ${year}.`, 4200);
        } catch (err) {
          console.error("Erro MAL:", err);
          showToast("Erro ao carregar MyAnimeList: " + err.message, 4600);
        }
      }

      function togglePin(kind, id) {
        const numId = _num(id);
        const m = ensureState();
        const year = getActiveYear();
        const isAnime = kind === "anime";
        const pinKey = isAnime ? "pinnedAnimeIds" : "pinnedMangaIds";
        const listKey = isAnime ? "anime" : "manga";

        const currentPins = new Set((m[pinKey] || []).map(_num));
        const wasPinned = currentPins.has(numId);

        if (wasPinned) currentPins.delete(numId);
        else currentPins.add(numId);

        m[pinKey] = [...currentPins];

        const cache = readFullCache(m.username);
        if (cache) {
          rebuildYearArrays(m, cache, year);
        } else if (wasPinned) {
          // Sem cache completo local: remove apenas se não casar com o ano por data
          m[listKey] = (m[listKey] || []).filter((it) => {
            if (_num(it.id) !== numId) return true;
            return classifyForYear(it, year, currentPins) !== "other";
          });
        }

        persistLocalState();
        renderHero();
        renderGrid();

        if (isMalModalOpen()) {
          if (ui.tab === "pin") {
            const el = document.getElementById("malPinResults");
            if (el) el.innerHTML = buildPinResultsHtml(m);
          } else {
            document.getElementById("detailBody").innerHTML = buildDetailHtml(m);
          }
        }
        showToast(wasPinned ? "Destaque removido." : `📌 Fixado em ${year}!`);
      }

      function setTab(tab) {
        ui.tab = tab;
        if (isMalModalOpen()) {
          document.getElementById("detailBody").innerHTML = buildDetailHtml(ensureState());
        }
      }

      function setPinFilter(field, val) {
        if (field === "kind") ui.pinKind = val;
        if (field === "scope") ui.pinScope = val;
        if (isMalModalOpen()) {
          document.getElementById("detailBody").innerHTML = buildDetailHtml(ensureState());
        }
      }

      function onPinSearch(value) {
        ui.pinQuery = String(value || "");
        const el = document.getElementById("malPinResults");
        if (el) el.innerHTML = buildPinResultsHtml(ensureState());
      }

      return {
        buildCardContentHtml,
        buildDetailHtml,
        loadFromInput,
        togglePin,
        setTab,
        setPinFilter,
        onPinSearch
      };
    })();
    window.MalTracker = MalTracker;

    async function loadCoversMap() {
      if (coversMapCache) return coversMapCache;
      try {
        const res = await fetch("./covers-map.json", { cache: "no-store" });
        if (!res.ok) { coversMapCache = {}; return coversMapCache; }
        const data = await res.json();
        coversMapCache = (data && typeof data === "object") ? data : {};
      } catch (_) {
        coversMapCache = {};
      }
      return coversMapCache;
    }

    function resolveBookCover(book) {
      const id = String(book?.skoobId || "").trim();
      const driveId = id && coversMapCache ? coversMapCache[id] : "";
      if (driveId && /^[a-zA-Z0-9_-]{10,}$/.test(String(driveId))) {
        return `https://drive.google.com/thumbnail?id=${encodeURIComponent(driveId)}&sz=w400`;
      }
      return safeUrl(book?.cover) || svgDataUri(book?.title || "Livro", book?.author || "Skoob", book?.color || "#7c3f1d", "#1e293b", "📚");
    }

    function safeUrl(url) {
      if (!url || typeof url !== "string") return "";
      const t = url.trim();
      if (/^https?:\/\//i.test(t) || /^data:image\/(png|jpeg|jpg|webp|svg\+xml);/i.test(t)) return t;
      return "";
    }

    function num(v, fallback = 0) {
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    }

    function clamp(v, min, max) {
      return Math.max(min, Math.min(max, v));
    }

    function fmtNum(n) {
      return num(n).toLocaleString("pt-BR");
    }

    function fmtDate(iso) {
      if (!iso) return "—";
      try {
        const d = new Date(iso);
        if (isNaN(d.getTime())) return "—";
        return d.toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      } catch (e) {
        return "—";
      }
    }

    function svgDataUri(title, subtitle, c1, c2, emoji) {
      const safeT = String(title || "").replace(/[<>&'"]/g, "");
      const safeS = String(subtitle || "").replace(/[<>&'"]/g, "");
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 280">` +
        `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
        `<stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/>` +
        `</linearGradient></defs>` +
        `<rect width="400" height="280" fill="url(#g)"/>` +
        `<circle cx="320" cy="70" r="90" fill="rgba(255,255,255,0.12)"/>` +
        `<circle cx="70" cy="240" r="110" fill="rgba(0,0,0,0.18)"/>` +
        `<text x="200" y="118" font-size="54" text-anchor="middle" font-family="sans-serif">${emoji}</text>` +
        `<text x="200" y="176" font-size="24" font-weight="700" fill="#ffffff" text-anchor="middle" font-family="system-ui,sans-serif">${safeT}</text>` +
        `<text x="200" y="206" font-size="14" fill="rgba(255,255,255,0.84)" text-anchor="middle" font-family="monospace">${safeS}</text>` +
        `</svg>`;
      return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    }

    function loadScript(src) {
      return new Promise((resolve, reject) => {
        if (document.querySelector(`script[src="${src}"]`)) { resolve(); return; }
        const s = document.createElement("script");
        s.src = src;
        s.async = true;
        s.defer = true;
        s.onload = () => resolve();
        s.onerror = () => reject(new Error("Falha ao carregar script: " + src));
        document.head.appendChild(s);
      });
    }

    function showToast(msg, ms = 3200) {
      const host = document.getElementById("toastHost");
      if (!host) return;
      const el = document.createElement("div");
      el.className = "toast";
      el.textContent = msg;
      host.appendChild(el);
      setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity 0.25s"; setTimeout(() => el.remove(), 260); }, ms);
    }

    /* =====================================================================
       DADOS INICIAIS (2026 & 2025) — 8 CATEGORIAS COMPLETAS
       ===================================================================== */
    function buildDefaultMusic() {
      return {
        minutes: 34280,
        songsCount: 1284,
        vibe: "Synthwave & Lo-Fi Noturno",
        topArtist: "The Midnight",
        topSong: "Sunset (Live)",
        playlistUrl: "https://music.youtube.com/",
        recapPalette: 0,
        topSongs: [
          { title: "Sunset", artist: "The Midnight", plays: 142 },
          { title: "Blinding Lights", artist: "The Weeknd", plays: 118 },
          { title: "Resonance", artist: "HOME", plays: 109 },
          { title: "Midnight City", artist: "M83", plays: 94 },
          { title: "Unravel (Acoustic)", artist: "TK", plays: 87 }
        ],
        topArtists: [
          { name: "The Midnight", minutes: 4820, genre: "Synthwave" },
          { name: "Daft Punk", minutes: 3610, genre: "Eletrônica" },
          { name: "RADWIMPS", minutes: 2940, genre: "J-Rock / OST" },
          { name: "Hans Zimmer", minutes: 2450, genre: "Trilha Sonora" },
          { name: "M83", minutes: 2110, genre: "Dream Pop" }
        ],
        monthlyMinutes: [2200, 2410, 2790, 2540, 2980, 3120, 3400, 3180, 2890, 3050, 2920, 2800]
      };
    }

    function buildDefaultYear2026() {
      return {
        profile: {
          name: "Ricardo",
          handle: "@ricardo",
          bio: "Hub anual para livros, cinema, animes, webtoons, PC (Steam), Xbox, música no YouTube Music e memórias no Google Photos.",
          tagline: "TEMPORADA 2026"
        },
        books: {
          count: 18,
          pages: 6420,
          goal: 20,
          topTitle: "Wool (Silo #1)",
          quote: "Se a mentira mantém as pessoas vivas, quanto vale a verdade do lado de fora?",
          items: [
            { title: "Wool (Silo #1)", author: "Hugh Howey", pages: 594, rating: 5, color: "#c27d28" },
            { title: "Shift (Silo #2)", author: "Hugh Howey", pages: 572, rating: 5, color: "#9c5221" },
            { title: "Dust (Silo #3)", author: "Hugh Howey", pages: 458, rating: 4.8, color: "#7c3f1d" },
            { title: "Verity", author: "Colleen Hoover", pages: 324, rating: 4.5, color: "#7b2cbf" },
            { title: "Tales from the Shadowhunter Academy", author: "Cassandra Clare", pages: 656, rating: 4.4, color: "#1d4e89" },
            { title: "Duna", author: "Frank Herbert", pages: 680, rating: 5, color: "#b5651d" }
          ]
        },
        movies: {
          moviesCount: 42,
          seriesCount: 11,
          hoursWatched: 168,
          topTitle: "Avengers: Doomsday",
          spoilerNote: "O confronto no multiverso encerra arcos clássicos de X-Men e conecta a nova fase com um gancho surreal pós-créditos.",
          items: [
            { title: "Avengers: Doomsday", type: "Filme", rating: 5, note: "Estreia épica de dezembro com clima nostálgico." },
            { title: "Pluribus", type: "Série", rating: 4.9, note: "Atuação brilhante acompanhando a trajetória de Carol." },
            { title: "Deadpool & Wolverine", type: "Filme", rating: 4.7, note: "Ritmo frenético e fan-service na medida certa." },
            { title: "Duna: Parte 2", type: "Filme", rating: 5, note: "Cinematografia e som de arrepiar." },
            { title: "Severance (T2)", type: "Série", rating: 4.8, note: "Suspense psicológico impecável." }
          ]
        },
        anime: {
          count: 14,
          episodes: 268,
          topTitle: "Frieren: Beyond Journey's End",
          topOp: "Yuusha — YOASOBI",
          seasons: { Inverno: 3, Primavera: 4, Verão: 3, Outono: 4 },
          items: [
            { title: "Frieren", episodes: 28, studio: "Madhouse", rating: 5 },
            { title: "DanDaDan", episodes: 12, studio: "Science SARU", rating: 4.8 },
            { title: "Solo Leveling", episodes: 25, studio: "A-1 Pictures", rating: 4.7 },
            { title: "Dungeon Meshi", episodes: 24, studio: "Trigger", rating: 4.6 }
          ]
        },
        manga: {
          count: 9,
          chapters: 540,
          webtoonMode: true,
          topTitle: "Solo Leveling: Ragnarok",
          items: [
            { title: "Solo Leveling: Ragnarok", format: "Webtoon", chapters: 112, status: "Lendo", panelNote: "Arte vertical incrível e ritmo de ação contínuo." },
            { title: "Omniscient Reader", format: "Webtoon", chapters: 195, status: "Em dia", panelNote: "Reviravoltas metalinguísticas brilhantes." },
            { title: "Tower of God", format: "Webtoon", chapters: 140, status: "Lendo", panelNote: "Construção de mundo gigante e misteriosa." },
            { title: "Berserk (Vol. 1–12)", format: "Mangá", chapters: 93, status: "Coleção", panelNote: "Traço detalhado e narrativa densa." }
          ]
        },
        steam: {
          hours: 612,
          gamesPlayed: 24,
          completed: 6,
          achievements: 318,
          topGame: "Fields of Mistria",
          inputSetup: "Teclado & Mouse",
          items: [
            { title: "Fields of Mistria", hours: 186, achievements: 42, status: "100% Renown" },
            { title: "Necesse", hours: 142, achievements: 61, status: "Incursions Endgame" },
            { title: "The Sims 3", hours: 94, achievements: 18, status: "Clássico Eterno" },
            { title: "Hades II", hours: 78, achievements: 39, status: "Em progresso" }
          ]
        },
        xbox: {
          gamerscoreYear: 8450,
          gamerscoreGoal: 10000,
          achievements: 214,
          gamePassTried: 17,
          topGame: "Forza Horizon 5",
          rareAchievement: "Lenda do Horizonte (0,8% dos jogadores)",
          items: [
            { title: "Forza Horizon 5", gs: 2150, hours: 68, status: "Concluído" },
            { title: "Indiana Jones and the Great Circle", gs: 1800, hours: 41, status: "Zerado" },
            { title: "Hollow Knight", gs: 1450, hours: 55, status: "Em andamento" },
            { title: "Starfield", gs: 1200, hours: 49, status: "Exploração" }
          ]
        },
        music: buildDefaultMusic(),
        photos: {
          total: 2840,
          topLocation: "Poços de Caldas, MG",
          favoriteAlbum: "Noites de Inverno & Gatos",
          monthly: [190, 215, 240, 205, 310, 260, 295, 230, 198, 225, 242, 230],
          items: [
            {
              title: "Noite Cozy Gamer",
              date: "2026-11-18",
              location: "Setup Casa",
              url: svgDataUri("Noite Cozy", "Setup + Luzes Neon", "#312e81", "#7c3aed", "🎮")
            },
            {
              title: "Trilha & Fim de Tarde",
              date: "2026-08-14",
              location: "Minas Gerais",
              url: svgDataUri("Pôr do Sol", "Trilha em MG", "#065f46", "#f59e0b", "🌄")
            },
            {
              title: "Soneca dos Gatos",
              date: "2026-07-03",
              location: "Sofá Favorito",
              url: svgDataUri("Momento Felino", "Paz no Domingo", "#1e3a8a", "#06b6d4", "🐾")
            },
            {
              title: "Estreia no Cinema",
              date: "2026-12-17",
              location: "Sessão IMAX",
              url: svgDataUri("Sessão Épica", "Dezembro 2026", "#7f1d1d", "#e63946", "🍿")
            }
          ]
        }
      };
    }

    function buildDefaultYear2025() {
      const y = buildDefaultYear2026();
      y.profile.tagline = "ARQUIVO 2025";
      y.books.count = 13; y.books.pages = 4210; y.books.goal = 15;
      y.movies.moviesCount = 34; y.movies.seriesCount = 8; y.movies.hoursWatched = 132;
      y.anime.count = 10; y.anime.episodes = 192;
      y.manga.count = 6; y.manga.chapters = 310;
      y.steam.hours = 485; y.steam.gamesPlayed = 19; y.steam.completed = 4;
      y.xbox.gamerscoreYear = 6120; y.xbox.achievements = 160;
      y.music.minutes = 26940; y.music.songsCount = 980; y.music.topArtist = "Daft Punk"; y.music.topSong = "Instant Crush";
      y.photos.total = 2190;
      return y;
    }

    function buildDefaultState() {
      return {
        schemaVersion: 2,
        updatedAt: new Date().toISOString(),
        activeYear: "2026",
        years: {
          "2026": buildDefaultYear2026(),
          "2025": buildDefaultYear2025()
        }
      };
    }

    function migrateYearData(yearObj, yearKey) {
      const def = buildDefaultYear2026();
      if (!yearObj || typeof yearObj !== "object") return def;
      const merged = Object.assign({}, def, yearObj);
      merged.profile = Object.assign({}, def.profile, yearObj.profile || { tagline: "TEMPORADA " + yearKey });
      merged.books = Object.assign({}, def.books, yearObj.books || {});
      if (!Array.isArray(merged.books.items)) merged.books.items = def.books.items;
      merged.movies = Object.assign({}, def.movies, yearObj.movies || {});
      if (!Array.isArray(merged.movies.items)) merged.movies.items = def.movies.items;
      merged.anime = Object.assign({}, def.anime, yearObj.anime || {});
      if (!Array.isArray(merged.anime.items)) merged.anime.items = def.anime.items;
      merged.anime.seasons = Object.assign({}, def.anime.seasons, (yearObj.anime && yearObj.anime.seasons) || {});
      merged.manga = Object.assign({}, def.manga, yearObj.manga || {});
      if (!Array.isArray(merged.manga.items)) merged.manga.items = def.manga.items;
      merged.steam = Object.assign({}, def.steam, yearObj.steam || {});
      if (!Array.isArray(merged.steam.items)) merged.steam.items = def.steam.items;
      merged.xbox = Object.assign({}, def.xbox, yearObj.xbox || {});
      if (!Array.isArray(merged.xbox.items)) merged.xbox.items = def.xbox.items;
      merged.steam.items = merged.steam.items.map((g) => ({ ...g, appid: num(g.appid) || "" }));
      // Migração retrocompatível: backups antigos de 7 categorias ganham YouTube Music
      merged.music = Object.assign({}, buildDefaultMusic(), yearObj.music || {});
      if (!Array.isArray(merged.music.topSongs)) merged.music.topSongs = def.music.topSongs;
      if (!Array.isArray(merged.music.topArtists)) merged.music.topArtists = def.music.topArtists;
      if (!Array.isArray(merged.music.monthlyMinutes) || merged.music.monthlyMinutes.length !== 12) merged.music.monthlyMinutes = def.music.monthlyMinutes;
      merged.photos = Object.assign({}, def.photos, yearObj.photos || {});
      if (!Array.isArray(merged.photos.items)) merged.photos.items = def.photos.items;
      if (!Array.isArray(merged.photos.monthly) || merged.photos.monthly.length !== 12) merged.photos.monthly = def.photos.monthly;
      return merged;
    }

    function normalizeState(raw) {
      if (!raw || typeof raw !== "object") return buildDefaultState();
      // Suporta backup de ano único antigo ou envelope multi-ano
      if (!raw.years && (raw.books || raw.movies || raw.steam)) {
        const yk = String(raw.year || "2026");
        return {
          schemaVersion: 2,
          updatedAt: raw.updatedAt || new Date().toISOString(),
          activeYear: yk,
          years: { [yk]: migrateYearData(raw, yk) }
        };
      }
      const out = {
        schemaVersion: 2,
        updatedAt: raw.updatedAt || new Date().toISOString(),
        activeYear: raw.activeYear || "2026",
        years: {}
      };
      const keys = Object.keys(raw.years || {});
      if (keys.length === 0) return buildDefaultState();
      keys.forEach((k) => { out.years[k] = migrateYearData(raw.years[k], k); });
      if (!out.years[out.activeYear]) out.activeYear = keys.sort().reverse()[0];
      return out;
    }

    /* =====================================================================
       PREFERÊNCIAS & ESTADO GLOBAL
       ===================================================================== */
    function loadPrefs() {
      try {
        const p = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
        return {
          theme: p.theme || "cyber-dark",
          viewMode: p.viewMode || "grid",
          filter: p.filter || "all",
          konamiUnlocked: Boolean(p.konamiUnlocked),
          recapPalette: num(p.recapPalette, 0)
        };
      } catch (e) {
        return { theme: "cyber-dark", viewMode: "grid", filter: "all", konamiUnlocked: false, recapPalette: 0 };
      }
    }

    function savePrefs() {
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) {}
    }

    function loadState() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return buildDefaultState();
        return normalizeState(JSON.parse(raw));
      } catch (e) {
        return buildDefaultState();
      }
    }

    let prefs = loadPrefs();
    let appState = loadState();
    let activeSpoilerRevealed = false;
    let activePolaroidIndex = 0;
    let currentDetailCat = null;
    let activeCmsTab = "profile";
    let cmsDraftYear = null;

    function getYearData() {
      return appState.years[appState.activeYear] || migrateYearData(null, appState.activeYear);
    }

    function persistLocalState(triggerCloud = true) {
      appState.updatedAt = new Date().toISOString();
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(appState));
      } catch (e) {
        showToast("Aviso: espaço de armazenamento local quase cheio.", 4000);
      }
      if (triggerCloud && typeof window.scheduleDriveCloudSync === "function") {
        window.scheduleDriveCloudSync();
      }
    }

    function countStateItems(st) {
      if (!st || !st.years) return 0;
      let total = 0;
      Object.values(st.years).forEach((y) => {
        total += (y.books?.items?.length || 0) + (y.movies?.items?.length || 0) +
                 (y.anime?.items?.length || 0) + (y.manga?.items?.length || 0) +
                 (y.steam?.items?.length || 0) + (y.xbox?.items?.length || 0) +
                 (y.music?.topSongs?.length || 0) + (y.photos?.items?.length || 0);
      });
      return total;
    }

    /* =====================================================================
       MOTOR DE ÁUDIO SYNTH OFFLINE (WEB AUDIO API) PARA YOUTUBE MUSIC
       ===================================================================== */
    const SynthPlayer = {
      ctx: null,
      gain: null,
      timer: null,
      step: 0,
      playing: false,
      chords: [
        [220.0, 261.63, 329.63, 392.0], // Am7
        [174.61, 220.0, 261.63, 329.63], // Fmaj7
        [196.0, 246.94, 293.66, 392.0],  // G6
        [164.81, 196.0, 246.94, 329.63]  // Em7
      ],
      playChord() {
        if (!this.ctx || !this.playing) return;
        const now = this.ctx.currentTime;
        const freqs = this.chords[this.step % this.chords.length];
        this.step++;
        freqs.forEach((f, idx) => {
          const osc = this.ctx.createOscillator();
          const env = this.ctx.createGain();
          const filter = this.ctx.createBiquadFilter();
          osc.type = idx === 0 ? "triangle" : "sine";
          osc.frequency.setValueAtTime(f * (idx === 0 ? 0.5 : 1), now);
          filter.type = "lowpass";
          filter.frequency.setValueAtTime(850, now);
          env.gain.setValueAtTime(0.0001, now);
          env.gain.exponentialRampToValueAtTime(idx === 0 ? 0.14 : 0.055, now + 0.35);
          env.gain.exponentialRampToValueAtTime(0.0001, now + 2.35);
          osc.connect(filter);
          filter.connect(env);
          env.connect(this.gain);
          osc.start(now);
          osc.stop(now + 2.4);
        });
      },
      toggle() {
        try {
          if (!this.playing) {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) { showToast("Web Audio não suportado neste navegador."); return false; }
            if (!this.ctx) {
              this.ctx = new AudioCtx();
              this.gain = this.ctx.createGain();
              this.gain.gain.value = 0.55;
              this.gain.connect(this.ctx.destination);
            }
            if (this.ctx.state === "suspended") this.ctx.resume();
            this.playing = true;
            this.playChord();
            this.timer = setInterval(() => this.playChord(), 2200);
          } else {
            this.playing = false;
            clearInterval(this.timer);
            this.timer = null;
          }
          return this.playing;
        } catch (e) {
          this.playing = false;
          showToast("Não foi possível iniciar o sintetizador local.");
          return false;
        }
      },
      stop() {
        this.playing = false;
        clearInterval(this.timer);
        this.timer = null;
      }
    };

    /* =====================================================================
       CÁLCULO DE RPG (NÍVEL, XP, ARQUÉTIPO & RADAR DE 8 EIXOS)
       ===================================================================== */
    function computeRpg(y) {
      y = y || {};
      const mal = y.mal || {};
      const malAnime = Array.isArray(mal.anime) ? mal.anime : [];
      const malManga = Array.isArray(mal.manga) ? mal.manga : [];

      const animeEpisodes = malAnime.length
        ? malAnime.reduce((acc, it) => acc + (Number(it.progress) || 0), 0)
        : num(y.anime?.episodes);

      const mangaChapters = malManga.length
        ? malManga.reduce((acc, it) => acc + (Number(it.progress) || 0), 0)
        : num(y.manga?.chapters);

      const booksPages = num(y.books?.pages) || (num(y.books?.count) * 350);
      const booksCount = num(y.books?.count);

      const trakt = y.movies?.trakt || {};
      const moviesCount = num(trakt.totalMovies ?? y.movies?.moviesCount);
      const seriesCount = num(trakt.seriesCount ?? y.movies?.seriesCount);
      const traktEpisodes = num(trakt.totalEpisodes);
      const traktHours = num(trakt.hoursWatched ?? y.movies?.hoursWatched);

      const steamHours = num(y.steam?.hours);
      const steamGames = num(y.steam?.gamesPlayed ?? (Array.isArray(y.steam?.items) ? y.steam.items.length : 0));

      const xboxGs = num(y.xbox?.gamerscoreYear);
      const xboxAch = num(y.xbox?.achievements);

      const musicMinutes = num(y.music?.minutes);
      const musicPlays = num(y.music?.ytmPlays) || num(y.music?.songsCount);

      const photosCount = num(y.photos?.total) || (Array.isArray(y.photos?.items) ? y.photos.items.length : 0);

      // "Pontos brutos" de engajamento por eixo, lendo dados reais
      const axes = [
        {
          key: "books",
          label: "Livros",
          raw: booksPages * 1.0,
          display: `${fmtNum(booksPages)} págs`,
          sub: `${fmtNum(booksCount)} livros`
        },
        {
          key: "movies",
          label: "Filmes e Séries",
          raw: traktEpisodes * 2 + moviesCount * 5 + traktHours * 2,
          display: `${fmtNum(traktHours)}h`,
          sub: `${fmtNum(moviesCount)} filmes • ${fmtNum(traktEpisodes)} eps`
        },
        {
          key: "anime",
          label: "Animes",
          raw: animeEpisodes * 4,
          display: `${fmtNum(animeEpisodes)} eps`,
          sub: malAnime.length ? `${fmtNum(malAnime.length)} títulos` : `${fmtNum(y.anime?.count || 0)} títulos`
        },
        {
          key: "manga",
          label: "Mangás",
          raw: mangaChapters * 1.8,
          display: `${fmtNum(mangaChapters)} caps`,
          sub: malManga.length ? `${fmtNum(malManga.length)} obras` : `${fmtNum(y.manga?.count || 0)} obras`
        },
        {
          key: "steam",
          label: "Steam",
          raw: steamHours * 2 + steamGames * 10,
          display: `${fmtNum(steamHours)}h`,
          sub: `${fmtNum(steamGames)} jogos`
        },
        {
          key: "xbox",
          label: "Xbox",
          raw: xboxGs / 6 + xboxAch * 3,
          display: `${fmtNum(xboxGs)} GS`,
          sub: `${fmtNum(xboxAch)} conquistas`
        },
        {
          key: "music",
          label: "Música",
          raw: musicMinutes * 0.25 + musicPlays * 0.2,
          display: `${fmtNum(musicMinutes)}m`,
          sub: `${fmtNum(musicPlays)} plays`
        },
        {
          key: "photos",
          label: "Fotos",
          raw: photosCount * 1.2,
          display: `${fmtNum(photosCount)} fotos`,
          sub: "Google Photos"
        }
      ];

      // Normalização por raiz quadrada + relativa ao maior eixo,
      // evitando que vários eixos fiquem "travados" em 100%.
      const sqrtVals = axes.map((a) => Math.sqrt(Math.max(0, a.raw)));
      const maxSqrt = Math.max(...sqrtVals, 1);

      const scores = axes.map((a, i) => {
        const hasValue = a.raw > 0;
        const val = hasValue
          ? Math.max(4, Math.min(100, Math.round((sqrtVals[i] / maxSqrt) * 100)))
          : 0;
        return {
          ...a,
          val
        };
      });

      // XP e nível a partir dos pontos brutos (mais equilibrado entre categorias)
      const xp = Math.round(axes.reduce((acc, a) => acc + a.raw, 0));
      const levelStep = 2400;
      const level = Math.max(1, Math.floor(xp / levelStep) + 1);
      const pct = Math.round(((xp % levelStep) / levelStep) * 100);

      // Arquétipo: ordena por pontos brutos; se os dois maiores forem próximos, perfil equilibrado
      const sortedByRaw = [...axes].sort((a, b) => b.raw - a.raw);
      const top1 = sortedByRaw[0] || { key: "books", raw: 0 };
      const top2 = sortedByRaw[1] || { key: "movies", raw: 0 };
      const balanced = top1.raw > 0 && top2.raw > 0 && (top1.raw / top2.raw) < 1.15;

      const archetypes = {
        books: "Sábio das Páginas",
        movies: "Cinéfilo & Seriófilo",
        anime: "Estrategista Shonen",
        manga: "Guardador de Painéis",
        steam: "Mestre do Backlog",
        xbox: "Caçador de Gamerscore",
        music: "Bardo Sonoro",
        photos: "Guardião das Memórias"
      };

      const archetype = balanced
        ? "Arquiteto Multiversal"
        : (archetypes[top1.key] || "Arquiteto Multiversal");

      // Índice de equilíbrio (média dos eixos em relação ao maior)
      const avgVal = scores.reduce((acc, s) => acc + s.val, 0) / scores.length;
      const maxVal = Math.max(...scores.map((s) => s.val), 1);
      const balancePct = Math.round((avgVal / maxVal) * 100);

      return {
        scores,
        xp,
        level,
        pct,
        archetype,
        balancePct,
        topKey: top1.key
      };
    }

    function renderRadarSvg(scores) {
      const svg = document.getElementById("radarSvg");
      if (!svg || !Array.isArray(scores) || !scores.length) return;

      const W = 360, H = 340;
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

      const cx = W / 2;
      const cy = H / 2 + 4;
      const maxR = 96;
      const n = scores.length;
      const angle = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / n;

      const maxRawScore = Math.max(...scores.map((s) => Number(s.raw) || 0), 0);
      const topIndex = scores.findIndex((s) => (Number(s.raw) || 0) === maxRawScore && maxRawScore > 0);

      let defs = `<defs>
        <linearGradient id="radarFillGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="var(--accent-main)" stop-opacity="0.42"/>
          <stop offset="100%" stop-color="var(--accent-alt)" stop-opacity="0.22"/>
        </linearGradient>
        <filter id="radarGlow" x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="3.2" result="blur"/>
          <feMerge>
            <feMergeNode in="blur"/>
            <feMergeNode in="SourceGraphic"/>
          </feMerge>
        </filter>
      </defs>`;

      // Anéis + marcações de escala no topo
      const rings = [0.25, 0.5, 0.75, 1].map((r) => {
        const pts = scores.map((_, i) => {
          const a = angle(i);
          return `${(cx + Math.cos(a) * maxR * r).toFixed(1)},${(cy + Math.sin(a) * maxR * r).toFixed(1)}`;
        }).join(" ");
        const tickVal = Math.round(r * 100);
        const ty = (cy - maxR * r + 3).toFixed(1);
        return `
          <polygon points="${pts}" fill="none"
                   stroke="rgba(255,255,255,${r === 1 ? 0.16 : 0.09})"
                   stroke-width="${r === 1 ? 1.3 : 1}"
                   stroke-dasharray="${r === 1 ? "0" : "3 3"}"/>
          <text x="${(cx + 4).toFixed(1)}" y="${ty}"
                fill="rgba(255,255,255,0.34)" font-size="8.5"
                font-family="JetBrains Mono, monospace">${tickVal}</text>
        `;
      }).join("");

      // Eixos
      const axesLines = scores.map((_, i) => {
        const a = angle(i);
        return `<line x1="${cx}" y1="${cy}"
                      x2="${(cx + Math.cos(a) * maxR).toFixed(1)}"
                      y2="${(cy + Math.sin(a) * maxR).toFixed(1)}"
                      stroke="rgba(255,255,255,0.11)" stroke-width="1"/>`;
      }).join("");

      // Polígono de dados
      const coords = scores.map((s, i) => {
        const a = angle(i);
        const v = clamp(num(s.val), 0, 100);
        const r = Math.max(4, (v / 100) * maxR);
        return {
          x: cx + Math.cos(a) * r,
          y: cy + Math.sin(a) * r,
          s
        };
      });

      const dataPts = coords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

      const polygon = `
        <polygon points="${dataPts}"
                 fill="url(#radarFillGrad)"
                 stroke="var(--accent-alt)"
                 stroke-width="2.2"
                 stroke-linejoin="round"
                 filter="url(#radarGlow)"/>
      `;

      // Pontos + tooltips
      const dots = coords.map((p, i) => {
        const isTop = i === topIndex;
        const tooltip = `${p.s.label}: ${p.s.display || Math.round(p.s.val) + "%"}${p.s.sub ? " (" + p.s.sub + ")" : ""} — ${p.s.val}%`;
        return `
          ${isTop ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="7.5"
                             fill="none" stroke="var(--accent-main)" stroke-opacity="0.55" stroke-width="2"/>` : ""}
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${isTop ? 4.4 : 3.6}"
                  fill="${isTop ? "var(--accent-main)" : "var(--accent-alt)"}"
                  stroke="#07090f" stroke-width="1.4">
            <title>${esc(tooltip)}</title>
          </circle>
        `;
      }).join("");

      // Labels em 2 linhas: nome do eixo + número real
      const labels = scores.map((s, i) => {
        const a = angle(i);
        const cosA = Math.cos(a);
        const sinA = Math.sin(a);
        const dist = maxR + 26;
        const lx = cx + cosA * dist;
        const ly = cy + sinA * dist;
        const anchor = Math.abs(cosA) < 0.22 ? "middle" : (cosA > 0 ? "start" : "end");
        const dy = sinA < -0.3 ? -4 : (sinA > 0.3 ? 8 : 0);

        const labelText = String(s.label || "");
        const labelFontSize = labelText.length > 11 ? 9 : 10.5;

        return `
          <text x="${lx.toFixed(1)}" y="${(ly + dy).toFixed(1)}"
                text-anchor="${anchor}" fill="var(--text-primary)"
                font-size="${labelFontSize}" font-weight="700"
                font-family="JetBrains Mono, monospace">
            <tspan x="${lx.toFixed(1)}">${esc(s.label)}</tspan>
            <tspan x="${lx.toFixed(1)}" dy="11.5" fill="var(--text-muted)"
                    font-size="9" font-weight="500">${esc(s.display || (s.val + "%"))}</tspan>
          </text>
        `;
      }).join("");

      svg.innerHTML = defs + rings + axesLines + polygon + dots + labels;
    }

    function layoutBookCoverCloud(host, count) {
      if (!host || !count) return;
      const gap = 6;
      const maxH = 220; // altura máxima da nuvem de capas
      const w = Math.max(220, host.clientWidth || 420);

      let best = { rows: 1, cols: count, width: 48, height: 70, hoverScale: 1.55 };
      const maxRows = count <= 2 ? 1 : 2;

      for (let rows = 1; rows <= maxRows; rows++) {
        const cols = Math.ceil(count / rows);
        const availW = (w - 8 - gap * (cols - 1)) / cols;
        const availH = (maxH - gap * (rows - 1)) / rows;
        const height = Math.min(availH, availW / 0.68);
        const width = height * 0.68;
        if (width > best.width) {
          best = {
            rows,
            cols,
            width,
            height,
            hoverScale: width >= 90 ? 1.25 : (width >= 70 ? 1.4 : 1.55)
          };
        }
      }

      best.width = clamp(best.width, 44, 150);
      best.height = best.width / 0.68;

      host.style.setProperty("--book-cover-w", best.width.toFixed(1) + "px");
      host.style.setProperty("--book-cover-h", best.height.toFixed(1) + "px");
      host.style.setProperty("--book-hover-scale", String(best.hoverScale));
    }

    function renderCoverCloud(y) {
      const host = document.getElementById("booksCoverCloud");
      if (!host) return;

      const books = (y.books && Array.isArray(y.books.items)) ? y.books.items : [];
      if (!books.length) {
        host.innerHTML = `<div class="help-txt">Importe seus livros do Skoob para preencher a nuvem de capas.</div>`;
        return;
      }

      const shown = books.slice(0, 12);
      const rotations = [-6, 4, -3, 6, -5, 3, -4, 5, -3, 4, -5, 3];
      const offsets = [3, -4, 5, -3, 4, -5, 2, -3, 4, -2, 3, -4];

      host.innerHTML = shown.map((b, i) => {
        const src = resolveBookCover(b);
        const fallback = svgDataUri(b.title || "Livro", b.author || "Skoob", b.color || "#7c3f1d", "#1e293b", "📚");
        const rot = rotations[i % rotations.length];
        const ty = offsets[i % offsets.length];
        return `
          <button type="button" class="cloud-cover-item"
            style="--rot:${rot}deg; --ty:${ty}px;"
            title="${esc(b.title)} — ${esc(b.author || "")}">
            <img src="${esc(src)}" data-fallback="${esc(fallback)}" alt="${esc(b.title)}"
              referrerpolicy="no-referrer"
              onerror="if(!this.dataset.done){this.dataset.done='1';this.src=this.dataset.fallback;}" />
            <span class="cloud-cap">${esc(b.title)}</span>
          </button>
        `;
      }).join("");

      layoutBookCoverCloud(host, shown.length);
      requestAnimationFrame(() => layoutBookCoverCloud(host, shown.length));
    }

    window.addEventListener("resize", () => {
    const host = document.getElementById("booksCoverCloud");
      if (host && host.children.length) {
        layoutBookCoverCloud(host, host.children.length);
      }
    });

    /* =====================================================================
       STEAM — helpers de exibição + modal de detalhes
       ===================================================================== */
    function fmtSteamPlaytime(seconds) {
      const s = Number(seconds) || 0;
      if (s <= 0) return "0m";
      if (s >= 3600) {
        const h = s / 3600;
        return h >= 10 ? `${Math.round(h)}h` : `${h.toFixed(1)}h`;
      }
      return `${Math.max(1, Math.round(s / 60))}m`;
    }

    function updateSteamGamesView() {
      const y = getYearData();
      const all = (y.steam && Array.isArray(y.steam.items)) ? y.steam.items : [];
      const q = (document.getElementById("steamGamesSearch")?.value || "").trim().toLowerCase();
      const sort = document.getElementById("steamGamesSort")?.value || "hours";
      const onlyNew = document.getElementById("steamFilterNew")?.checked || false;
      const onlyCtrl = document.getElementById("steamFilterController")?.checked || false;
      const minHours = Number(document.getElementById("steamFilterMinHours")?.value || 0);

      let list = all.slice();
      if (q) list = list.filter((g) => String(g.title || "").toLowerCase().includes(q));
      if (onlyNew) list = list.filter((g) => g.newThisYear);
      if (onlyCtrl) list = list.filter((g) => g.playedController);
      if (minHours > 0) list = list.filter((g) => (Number(g.hours) || 0) >= minHours);

      if (sort === "hours") {
        list.sort((a, b) => (Number(b.seconds || (b.hours || 0) * 3600) || 0) - (Number(a.seconds || (a.hours || 0) * 3600) || 0));
      } else if (sort === "sessions") {
        list.sort((a, b) => (Number(b.sessions) || 0) - (Number(a.sessions) || 0));
      } else if (sort === "alpha") {
        list.sort((a, b) => String(a.title || "").localeCompare(String(b.title || ""), "pt-BR"));
      }

      const host = document.getElementById("steamGamesList");
      const label = document.getElementById("steamGamesCountLabel");
      const filtered = q || onlyNew || onlyCtrl || minHours > 0;
      if (label) {
        label.textContent = filtered
          ? `${list.length} de ${all.length} jogos (filtros ativos)`
          : `${all.length} jogos jogados no ano`;
      }
      if (!host) return;

      host.innerHTML = list.length
        ? list.map((g, i) => renderSteamGameRow(g, i)).join("")
        : `<div class="help-txt">Nenhum jogo encontrado para os filtros selecionados.</div>`;
    }

    window.updateSteamGamesView = updateSteamGamesView;

    function buildSteamDetailHtml(st) {
      st = st || {};
      const comm = st.community || {};
      const pct = st.steamPercentiles || {};
      const mix = st.releaseMix || null;
      const mixTotal = mix ? (num(mix.newReleases) + num(mix.recentReleases) + num(mix.classicReleases)) : 0;
      const mixPct = (v) => mixTotal ? Math.round((num(v) / mixTotal) * 100) : 0;

      let kb = 100, ctrl = 0;
      if (st.inputSetup) {
        const m = String(st.inputSetup).match(/(\d+)%.*?(\d+)%/);
        if (m) { kb = num(m[1]); ctrl = num(m[2]); }
      }

      const commRows = [
        ["📸 Prints compartilhados", comm.screenshotsShared],
        ["✍️ Análises escritas", comm.writtenReviews],
        ["👥 Novos amigos", comm.friendsAdded],
        ["🎁 Presentes enviados", comm.giftsSent],
        ["🏅 Emblemas ganhos", comm.badgesEarned],
        ["💬 Posts em fóruns", comm.forumPosts],
        ["🛠 Itens da Workshop", comm.workshopSubscriptions],
        ["❤️ Reações dadas", comm.loyaltyReactions]
      ].filter(([, v]) => v != null);

      const pctRows = [
        ["Jogos vs. Steam", pct.gamesPlayedPct, pct.gamesPlayedAvg],
        ["Conquistas vs. Steam", pct.achievementsPct, pct.achievementsAvg],
        ["Streak vs. Steam", pct.streakPct, pct.streakAvg]
      ].filter(([, v]) => v != null);

      const totalGames = Array.isArray(st.items) ? st.items.length : 0;

      return `
        <div class="steam-detail-grid">
          <div class="steam-detail-tile">
            <small>Horas jogadas</small>
            <strong>${fmtNum(st.hours)}h</strong>
            <span>${st.totalSessions != null ? fmtNum(st.totalSessions) + " sessões" : ""}</span>
          </div>
          <div class="steam-detail-tile">
            <small>Conquistas (total)</small>
            <strong>${fmtNum(st.achievements)}</strong>
            <span>${st.rareAchievements ? fmtNum(st.rareAchievements) + " raras" : ""}${st.gamesWithAchievements ? " • " + fmtNum(st.gamesWithAchievements) + " jogos" : ""}</span>
          </div>
          <div class="steam-detail-tile">
            <small>Jogos jogados</small>
            <strong>${fmtNum(st.gamesPlayed != null ? st.gamesPlayed : totalGames)}</strong>
            <span>${st.streakDays != null ? num(st.streakDays) + " dias de streak" : ""}</span>
          </div>
          <div class="steam-detail-tile">
            <small>Mais jogado</small>
            <strong style="font-size:15px;">${esc(st.topGame || "—")}</strong>
            <span>${esc(st.inputSetup || "")}</span>
          </div>
        </div>

        <div>
          <div class="steam-release-legend" style="margin-bottom:4px;">
            <span>CONTROLE ${ctrl}%</span>
            <span>TECLADO/MOUSE ${kb}%</span>
          </div>
          <div class="steam-split-bar">
            <span style="width:${kb}%;background:var(--cat-steam);"></span>
            <span style="width:${ctrl}%;background:var(--accent-main);"></span>
          </div>
        </div>

        ${st.monthlySeconds ? `
          <div>
            <div class="steam-release-legend" style="margin-bottom:4px;">
              <span>ATIVIDADE MENSAL (horas)</span>
              <span>Ano</span>
            </div>
            ${buildMonthlyBarsHtml(st.monthlySeconds)}
          </div>
        ` : ""}

        ${mixTotal ? `
          <div>
            <div class="steam-release-legend" style="margin-bottom:4px;">
              <span>MIX DE LANÇAMENTOS (${mixTotal} títulos)</span>
              <span>Ano</span>
            </div>
            <div class="steam-release-bar" style="height:12px;">
              <span class="steam-release-seg steam-release-new" style="width:${mixPct(mix.newReleases)}%"></span>
              <span class="steam-release-seg steam-release-recent" style="width:${mixPct(mix.recentReleases)}%"></span>
              <span class="steam-release-seg steam-release-classic" style="width:${mixPct(mix.classicReleases)}%"></span>
            </div>
            <div class="steam-release-legend" style="margin-top:4px;">
              <span>🔵 Novos: ${num(mix.newReleases)}</span>
              <span>🟢 Recentes: ${num(mix.recentReleases)}</span>
              <span>🟠 Clássicos: ${num(mix.classicReleases)}</span>
            </div>
          </div>
        ` : ""}

        ${commRows.length ? `
          <div>
            <div class="card-tag" style="margin-bottom:8px;">🌐 Comunidade Steam</div>
            <div class="steam-detail-grid" style="grid-template-columns:repeat(2,minmax(0,1fr));">
              ${commRows.map(([label, val]) => `
                <div class="steam-detail-tile">
                  <small>${esc(label)}</small>
                  <strong style="font-size:16px;">${fmtNum(val)}</strong>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ""}

        ${pctRows.length ? `
          <div>
            <div class="card-tag" style="margin-bottom:8px;">📊 Você vs. Média do Steam</div>
            <div class="rank-list">
              ${pctRows.map(([label, p, avg]) => `
                <div class="rank-item">
                  <div class="rank-main"><strong>${esc(label)}</strong><span>Média Steam: ${fmtNum(avg)}</span></div>
                  <div class="rank-right">${num(p)}º percentil</div>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ""}

        <div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
            <div class="card-tag">🎮 Biblioteca completa do ano</div>
            <span id="steamGamesCountLabel" class="help-txt">${totalGames} jogos jogados no ano</span>
          </div>

          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
            <input type="text" id="steamGamesSearch" class="input"
                   style="flex:1;min-width:180px;padding:7px 10px;font-size:12.5px;"
                   placeholder="Filtrar jogos por nome..."
                   oninput="updateSteamGamesView()" />
            <select id="steamGamesSort" class="select-pill" style="height:34px;font-size:12.5px;"
                    onchange="updateSteamGamesView()">
              <option value="hours">Mais jogados (horas)</option>
              <option value="sessions">Mais sessões</option>
              <option value="alpha">Ordem alfabética</option>
            </select>
          </div>

          <div class="steam-filter-chips">
            <label class="steam-filter-chip">
              <input type="checkbox" id="steamFilterNew" onchange="updateSteamGamesView()" />
              <span>🆕 ${esc(appState.activeYear)}</span>
            </label>
            <label class="steam-filter-chip">
              <input type="checkbox" id="steamFilterController" onchange="updateSteamGamesView()" />
              <span>🎮 Controle</span>
            </label>
            <select id="steamFilterMinHours" class="select-pill" style="height:30px;font-size:12px;"
                    onchange="updateSteamGamesView()">
              <option value="0">Qualquer duração</option>
              <option value="1">≥ 1h</option>
              <option value="5">≥ 5h</option>
              <option value="20">≥ 20h</option>
              <option value="50">≥ 50h</option>
              <option value="100">≥ 100h</option>
            </select>
          </div>

          <div class="rank-list" id="steamGamesList" style="max-height:480px;overflow-y:auto;padding-right:4px;">
            ${(st.items || []).map((g, i) => renderSteamGameRow(g, i)).join("") || `<div class="help-txt">Nenhum jogo carregado ainda.</div>`}
          </div>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <input type="text" id="steamReplayInputModal" class="input mono"
                 style="flex:1;min-width:220px;"
                 placeholder="Cole o link do Replay ou SteamID..."
                 onclick="event.stopPropagation()" />
          <button type="button" class="btn btn-primary btn-sm"
                  onclick="event.stopPropagation(); syncSteamReplayFromWorker(document.getElementById('steamReplayInputModal').value)">
            Buscar
          </button>
          <button type="button" class="btn btn-sm"
                  title="Buscar dados atualizados (ignorar cache de 1h)"
                  onclick="event.stopPropagation(); syncSteamReplayFromWorker(document.getElementById('steamReplayInputModal').value || document.getElementById('steamReplayInput')?.value, true)">
            🔄 Atualizar
          </button>
        </div>
      `;
    }

      function buildTraktDetailHtml(m) {
      m = m || {};
      const t = m.trakt || {};
      const hasTrakt = Boolean(m.traktSyncedAt);
      const totalEpisodes = Number(t.totalEpisodes) || 0;
      const totalMovies = Number(t.totalMovies) || 0;
      const totalHours = t.totalMinutes ? Math.round(t.totalMinutes / 60) : (num(m.hoursWatched) || 0);
      const topShows = Array.isArray(t.topShows) ? t.topShows : [];
      const moviesList = Array.isArray(t.moviesList) ? t.moviesList : [];
      const monthly = Array.isArray(t.monthly) ? t.monthly : [];
      const days = Array.isArray(t.days) ? t.days : [];
      const featuredKeys = getTraktFeaturedKeys(m);
      const featuredSet = new Set(featuredKeys);
      const hasCustomFeatured = Array.isArray(m.featuredCovers) && m.featuredCovers.length > 0;

      const featuredHeaderHtml = (topShows.length || moviesList.length) ? `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 12px;border-radius:10px;background:var(--bg-glass);border:1px solid var(--border-subtle);">
          <span class="help-txt" style="margin:0;">
            📌 Capas fixadas no card: <strong style="color:var(--text-primary);">${featuredKeys.length}/${TRAKT_MAX_FEATURED}</strong>
            (selecione séries e/ou filmes abaixo)
          </span>
          ${hasCustomFeatured ? `<button type="button" class="btn btn-sm" onclick="event.stopPropagation(); traktResetFeatured()">↺ Automático</button>` : ""}
        </div>
      ` : "";

      const syncFields = `
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <input type="text" id="traktUserInputModal" class="input mono"
                 style="flex:1;min-width:180px;"
                 placeholder="Usuário Trakt (ex.: rjnegreiros)"
                 value="${esc(m.traktUsername || localStorage.getItem(TRAKT_USER_KEY) || "")}"
                 onclick="event.stopPropagation()" />
          <button type="button" class="btn btn-primary btn-sm"
                  onclick="event.stopPropagation(); syncTraktHistoryFromWorker(document.getElementById('traktUserInputModal').value, '${esc(appState.activeYear)}')">
            Buscar
          </button>
          <button type="button" class="btn btn-sm"
                  title="Ignorar cache e buscar de novo"
                  onclick="event.stopPropagation(); syncTraktHistoryFromWorker(document.getElementById('traktUserInputModal').value, '${esc(appState.activeYear)}', true)">
            🔄 Atualizar
          </button>
        </div>
      `;

      // Fallback: sem dados do Trakt ainda — mostra os itens legados
      if (!hasTrakt) {
        return `
          <div class="steam-detail-grid">
            <div class="steam-detail-tile"><small>Horas assistidas</small><strong>${fmtNum(m.hoursWatched)}h</strong></div>
            <div class="steam-detail-tile"><small>Filmes</small><strong>${fmtNum(m.moviesCount)}</strong></div>
            <div class="steam-detail-tile"><small>Séries</small><strong>${fmtNum(m.seriesCount)}</strong></div>
            <div class="steam-detail-tile"><small>Top do ano</small><strong style="font-size:15px;">${esc(m.topTitle || "—")}</strong></div>
          </div>
          <div class="rank-list">
            ${(m.items || []).map((it, i) => `
              <div class="rank-item">
                <div class="rank-num">${i + 1}</div>
                <div class="rank-main"><strong>${esc(it.title || "")}</strong><span>${esc(it.type || "")} • ${esc(it.note || "")}</span></div>
                <div class="rank-right">★ ${fmtNum(it.rating)}</div>
              </div>
            `).join("") || `<div class="help-txt">Sem itens manuais. Informe seu usuário Trakt e clique em Buscar para importar o histórico real.</div>`}
          </div>
          ${syncFields}
        `;
      }

      const monthlyTotals = monthly.map((x) => Number(x.total) || 0);

        const topShowCards = topShows.map((s) => {
        const poster = traktPosterUrl(s.images);
        const id = traktItemId(s);
        const key = traktCoverKey("show", s);
        const isPinned = Boolean(key && featuredSet.has(key));
        return `
          <div class="trakt-show-card${isPinned ? " featured" : ""}">
            ${poster
              ? `<img src="${esc(poster)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>`
              : `<div class="trakt-show-poster-empty">📺</div>`}
            <div class="trakt-show-meta">
              <strong>${esc(s.title || "")}</strong>
              <span>${s.year ? esc(s.year) + " • " : ""}${fmtNum(s.episodes)} eps${s.hours ? " • " + s.hours + "h" : ""}</span>
            </div>
            ${poster && id ? `
              <button type="button" class="trakt-pin-btn${isPinned ? " active" : ""}"
                      data-kind="show" data-id="${esc(id)}"
                      title="${isPinned ? "Remover capa do card" : "Fixar capa no card"}"
                      onclick="event.stopPropagation(); traktToggleFeatured(this.dataset.kind, this.dataset.id)">📌</button>
            ` : ""}
          </div>`;
      }).join("");

      const cinemaIds = m.cinemaIds || {};
      const movieFeaturedKeys = getTraktFeaturedMovieKeys(m);

      const moviesSorted = [...moviesList].sort((a, b) => {
        const aC = cinemaIds[String(a.traktId)] ? 1 : 0;
        const bC = cinemaIds[String(b.traktId)] ? 1 : 0;
        if (aC !== bC) return bC - aC;
        return (b.watches - a.watches) || (new Date(b.lastWatchedAt) - new Date(a.lastWatchedAt));
      });

      const moviesRows = moviesSorted.map((mv) => {
        const poster = traktPosterUrl(mv.images);
        const inCinema = Boolean(cinemaIds[String(mv.traktId)]);
        const mvId = traktItemId(mv);
        const isMovieFeat = movieFeaturedKeys.includes(`movie:${mvId}`);

        const badge = inCinema
          ? `<span class="cinema-badge" title="Assistido no cinema">🎟️ Cinema</span>`
          : "";

        return `
          <div class="trakt-movie-row${inCinema ? " cinema-watched" : ""}">
            ${poster
              ? `<img class="trakt-movie-poster" src="${esc(poster)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>`
              : `<div class="trakt-movie-poster trakt-movie-poster-empty">🎬</div>`}
            <div class="trakt-movie-info">
              <strong>${esc(mv.title || "")}${mv.year ? " (" + esc(mv.year) + ")" : ""} ${badge}</strong>
              <span>${fmtNum(mv.watches)} visualizaç${mv.watches === 1 ? "ão" : "ões"}${mv.runtime ? " • " + mv.runtime + " min" : ""}</span>
            </div>
            <div class="trakt-movie-actions">
              <button type="button" class="movie-feature-toggle${isMovieFeat ? " active" : ""}"
                      title="${isMovieFeat ? "Remover da linha de filmes do card" : "Fixar na linha de filmes do card"}"
                      onclick="event.stopPropagation(); traktToggleFeaturedMovie('${esc(mvId)}')">🎬</button>
              <button type="button" class="cinema-toggle${inCinema ? " active" : ""}"
                      title="${inCinema ? "Remover marcação de cinema" : "Marcar como assistido no cinema"}"
                      onclick="event.stopPropagation(); traktToggleCinema('${esc(mv.traktId)}')">🎟️</button>
            </div>
          </div>`;
      }).join("");

      const daysHtml = days.map((d) => {
        const dObj = new Date(d.date + "T00:00:00");
        const label = isNaN(dObj.getTime())
          ? d.date
          : dObj.toLocaleDateString("pt-BR", { weekday: "short", day: "2-digit", month: "short" });
        const itemsHtml = d.items.map((it) => {
          const poster = traktPosterUrl(it.images);
          const title = it.type === "movie"
            ? it.title
            : `${it.showTitle} • T${it.season}E${it.number}`;
          const sub = it.type === "episode" && it.episodeTitle
            ? `"${it.episodeTitle}"`
            : (it.year ? String(it.year) : "");
          return `
            <div class="trakt-day-item">
              ${poster
                ? `<img class="trakt-day-poster" src="${esc(poster)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>`
                : `<div class="trakt-day-poster trakt-day-poster-empty">${it.type === "movie" ? "🎬" : "📺"}</div>`}
              <div class="trakt-day-info">
                <strong>${esc(title)}</strong>
                <span>${esc(sub)}</span>
              </div>
            </div>`;
        }).join("");
        return `
          <div class="trakt-day-group">
            <div class="trakt-day-head">
              <span class="trakt-day-date">${esc(label)}</span>
              <span class="trakt-day-count">${fmtNum(d.count)} item${d.count > 1 ? "s" : ""}</span>
            </div>
            <div class="trakt-day-items">${itemsHtml}</div>
          </div>`;
      }).join("");

      return `
        <div class="steam-detail-grid">
          <div class="steam-detail-tile">
            <small>Horas assistidas</small>
            <strong>${fmtNum(totalHours)}h</strong>
            <span>${fmtNum(totalEpisodes + totalMovies)} visualizações</span>
          </div>
          <div class="steam-detail-tile">
            <small>Episódios</small>
            <strong>${fmtNum(totalEpisodes)}</strong>
            <span>${fmtNum(t.seriesCount || m.seriesCount || 0)} séries</span>
          </div>
          <div class="steam-detail-tile">
            <small>Filmes</small>
            <strong>${fmtNum(totalMovies)}</strong>
            <span>${fmtNum(t.moviesCount || m.moviesCount || 0)} títulos únicos</span>
          </div>
          <div class="steam-detail-tile">
            <small>Top do ano</small>
            <strong style="font-size:15px;">${esc((topShows[0] && topShows[0].title) || (moviesList[0] && moviesList[0].title) || m.topTitle || "—")}</strong>
            <span>${topShows[0] ? `${fmtNum(topShows[0].episodes)} eps assistidos` : (moviesList[0] ? `${fmtNum(moviesList[0].watches)} visualizações` : "")}</span>
          </div>
        </div>

        ${monthlyTotals.some((v) => v > 0) ? `
          <div>
            <div class="steam-release-legend" style="margin-bottom:4px;">
              <span>ATIVIDADE MENSAL (itens assistidos)</span>
              <span>${m.traktUsername ? "@" + esc(m.traktUsername) : ""}</span>
            </div>
            ${buildTraktMonthlyBars(monthly)}
          </div>
        ` : ""}

        ${topShows.length ? `
          <div>
            <div class="card-tag" style="margin-bottom:8px;">📺 Séries mais assistidas</div>
            <div class="trakt-shows-grid">${topShowCards}</div>
          </div>
        ` : ""}

        ${moviesList.length ? `
          <div style="display:flex;flex-direction:column;gap:8px;width:100%;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <div class="card-tag">🎬 Filmes assistidos</div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span class="help-txt">
                  ${fmtNum(moviesList.length)} títulos • ${fmtNum(moviesList.reduce((acc, m) => acc + (m.watches || 0), 0))} visualizações${Object.keys(m.cinemaIds || {}).length ? " • " + fmtNum(Object.keys(m.cinemaIds || {}).length) + " no cinema 🎟️" : ""}
                </span>
                <span class="help-txt" title="Filmes fixados na nova linha do card">🎬 ${getTraktFeaturedMovieKeys(m).length}/8 na linha</span>
                <button type="button" class="btn btn-sm" onclick="traktResetFeaturedMovies()" title="Restaurar seleção automática">↺</button>
              </div>
            </div>
            <div class="trakt-movies-list" style="max-height:420px;overflow-y:auto;padding-right:4px;width:100%;">
              ${moviesRows}
            </div>
          </div>
        ` : ""}

        <div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
            <div class="card-tag">📅 Histórico por dia</div>
            <span class="help-txt">${fmtNum(days.length)} dias com atividade</span>
          </div>
          <div class="trakt-days-list" style="max-height:460px;overflow-y:auto;padding-right:4px;">
            ${daysHtml || `<div class="help-txt">Nenhum item no histórico.</div>`}
          </div>
        </div>

        ${syncFields}
      `;
    }

    /* =====================================================================
       STEAM — helpers extras: gráfico mensal, capas, linha de jogo
       ===================================================================== */
    const STEAM_MONTH_LABELS = ["Jan","Fev","Mar","Abr","Mai","Jun","Jul","Ago","Set","Out","Nov","Dez"];

    function buildMonthlyBarsHtml(monthlySeconds) {
      if (!Array.isArray(monthlySeconds) || !monthlySeconds.length) return "";
      const max = Math.max(...monthlySeconds, 1);
      const cols = monthlySeconds.map((v, i) => {
        const pct = (v / max) * 100;
        const pctClamped = (pct > 0 && pct < 3) ? 3 : pct;
        const hours = Math.round(v / 3600);
        return `<div class="smb-col" title="${STEAM_MONTH_LABELS[i]} • ${hours}h">
                  <div class="smb-bar" style="height:${pctClamped.toFixed(1)}%"></div>
                </div>`;
      }).join("");
      const labels = STEAM_MONTH_LABELS.map((m) => `<span>${m.slice(0,1)}</span>`).join("");
      return `<div class="steam-monthly-bars">${cols}</div>
              <div class="steam-monthly-labels">${labels}</div>`;
    }

    function steamCoverUrl(appid) {
      return `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/library_600x900.jpg`;
    }
    function steamCoverFallback(appid) {
      return `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/header.jpg`;
    }

    function renderSteamGameRow(g, i) {
      const id = g.appid;
      const safeTitle = esc(g.title || ("Jogo #" + id));
      const cover = steamCoverUrl(id);
      const fallback = steamCoverFallback(id);
      return `
        <div class="rank-item steam-game-row">
          <div class="rank-num">${i + 1}</div>
          <img class="rank-cover"
               src="${cover}"
               alt=""
               loading="lazy"
               decoding="async"
               referrerpolicy="no-referrer"
               onerror="if(this.dataset.fb!=='2'){this.dataset.fb='2';this.src='${fallback}';}else{this.style.display='none';}" />
          <div class="rank-main">
            <strong>${safeTitle}</strong>
            <span>${esc(g.status || "")}</span>
          </div>
          <div class="rank-right">${esc(fmtSteamPlaytime(g.seconds != null ? g.seconds : (g.hours || 0) * 3600))}</div>
        </div>
      `;
    }

    /* =====================================================================
       RENDERIZAÇÃO DO HERO & GRADE BENTO (8 CATEGORIAS)
       ===================================================================== */
    function renderYearSelect() {
      const sel = document.getElementById("yearSelect");
      if (!sel) return;
      const years = Object.keys(appState.years).sort().reverse();
      sel.innerHTML = years.map((y) => `<option value="${esc(y)}"${y === appState.activeYear ? " selected" : ""}>${esc(y)}</option>`).join("");
      const brandY = document.getElementById("brandYear");
      if (brandY) brandY.textContent = appState.activeYear;
    }

    function renderHero() {
      const y = getYearData();
      const rpg = computeRpg(y);

      document.getElementById("heroYearPill").textContent = y.profile?.tagline || ("TEMPORADA " + appState.activeYear);
      document.getElementById("heroHandle").textContent = y.profile?.handle || "@geek";
      document.getElementById("heroName").textContent = y.profile?.name || "Explorador";
      document.getElementById("heroBio").textContent = y.profile?.bio || "";

      document.getElementById("xpLevelText").textContent = "Nível " + rpg.level;
      document.getElementById("xpValueText").textContent = fmtNum(rpg.xp) + " XP";
      document.getElementById("xpArchetype").textContent =
        rpg.archetype + (rpg.balancePct ? ` • Equilíbrio ${rpg.balancePct}%` : "");
      document.getElementById("xpFill").style.width = rpg.pct + "%";
      document.getElementById("heroKonamiBadge").style.display = prefs.konamiUnlocked ? "inline-flex" : "none";

      const steamHours = num(y.steam?.hours);
      const traktHours = num(y.movies?.trakt?.hoursWatched ?? y.movies?.hoursWatched);
      const totalScreenHours = steamHours + traktHours;

      const musicMinutes = num(y.music?.minutes);
      const musicPlays = num(y.music?.ytmPlays) || num(y.music?.songsCount);

      const booksCount = num(y.books?.count);
      const booksPages = num(y.books?.pages);

      const photosCount = num(y.photos?.total) || (Array.isArray(y.photos?.items) ? y.photos.items.length : 0);

      const malAnimeCount = Array.isArray(y.mal?.anime) ? y.mal.anime.length : 0;
      const malMangaCount = Array.isArray(y.mal?.manga) ? y.mal.manga.length : 0;

      const kpis = [
        {
          val: fmtNum(totalScreenHours) + "h",
          lbl: "Horas em telas & PC",
          sub: `${fmtNum(steamHours)}h Steam • ${fmtNum(traktHours)}h Trakt`
        },
        {
          val: fmtYtMinutes ? fmtYtMinutes(musicMinutes) : (fmtNum(musicMinutes) + "m"),
          lbl: "YouTube Music",
          sub: musicPlays ? `${fmtNum(musicPlays)} plays` : "histórico importado"
        },
        {
          val: fmtNum(booksCount) + " livros",
          lbl: `${fmtNum(booksPages)} págs`,
          sub: (malAnimeCount || malMangaCount)
            ? `MAL: ${fmtNum(malAnimeCount)} animes • ${fmtNum(malMangaCount)} mangás`
            : "Skoob / leitura"
        },
        {
          val: fmtNum(photosCount),
          lbl: "Fotos salvas",
          sub: "Google Photos"
        }
      ];

      document.getElementById("heroKpis").innerHTML = kpis.map((k) => `
        <div class="kpi" title="${esc(k.val + " — " + k.lbl + (k.sub ? " • " + k.sub : ""))}">
          <div class="kpi-val">${esc(k.val)}</div>
          <div class="kpi-lbl">${esc(k.lbl)}</div>
          ${k.sub ? `<div class="kpi-sub">${esc(k.sub)}</div>` : ""}
        </div>
      `).join("");

      renderRadarSvg(rpg.scores);
    }

    function buildSparklineSvg(values, color) {
      const max = Math.max(...values, 1);
      const w = 150, h = 42, pad = 4;
      const pts = values.map((v, i) => {
        const x = pad + (i * (w - pad * 2)) / Math.max(1, values.length - 1);
        const y = h - pad - ((v / max) * (h - pad * 2));
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(" ");
      return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:160px;height:42px;">` +
        `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>` +
        `</svg>`;
    }

    function renderGrid() {
      const y = getYearData();
      const grid = document.getElementById("bentoGrid");
      grid.className = "bento-grid" + (prefs.viewMode === "list" ? " list-view" : "");

      const f = prefs.filter;
      const match = (group) => f === "all" || f === group;

      const cards = [];

      // 1. LIVROS
      if (match("leitura")) {
        cards.push(`
          <article class="cat-card card-books span-6" data-cat="books" style="--cat-accent:var(--cat-books);">
            <div class="card-head">
              <div>
                <div class="card-tag">📚 Livros</div>
                <h3 class="card-title">Estante do Ano</h3>
              </div>
              <div class="card-big-stat"><strong>${fmtNum(y.books.count)}</strong><span>${fmtNum(y.books.pages)} págs</span></div>
            </div>
            <div class="card-visual">
              <div class="cover-cloud cover-cloud-card" id="booksCoverCloud" aria-label="Nuvem interativa de capas"></div>
              <div style="font-size:12px;color:var(--text-secondary);">Meta: <strong>${fmtNum(y.books.count)}/${fmtNum(y.books.goal)}</strong> • Destaque: ${esc(y.books.topTitle)}</div>
            </div>
            <div class="card-footer"><span class="highlight">“${esc((y.books.quote || "").slice(0, 48))}…”</span><span class="card-cta">ABRIR →</span></div>
          </article>
        `);
      }

      // 2. FILMES & SÉRIES
      if (match("telas")) {
        const movies = y.movies || {};
        const traktData = movies.trakt || {};
        const hasTrakt = Boolean(movies.traktSyncedAt);
        const featuredCovers = getTraktFeaturedItems(movies);
        const traktTopShow = movies.topShow || (traktData.topShows && traktData.topShows[0]) || null;
        const traktMoviesList = Array.isArray(traktData.moviesList) ? traktData.moviesList : [];
        const traktLastMovie = movies.lastMovie || (traktMoviesList.length
          ? [...traktMoviesList].sort((a, b) => new Date(b.lastWatchedAt || 0) - new Date(a.lastWatchedAt || 0))[0]
          : null);
        const traktFooterTitle = (traktTopShow && traktTopShow.title) || "";

        cards.push(`
          <article class="cat-card card-movies span-6" data-cat="movies" style="--cat-accent:var(--cat-movies);">
            <div class="card-head">
              <div>
                <div class="card-tag">
                  🎬 Filmes & Séries
                  ${hasTrakt ? `<span style="margin-left:6px;padding:1px 6px;border-radius:999px;background:rgba(230,57,70,0.2);font-size:9px;border:1px solid rgba(230,57,70,0.45);">✨ TRAKT</span>` : ""}
                </div>
                <h3 class="card-title">Tela do Ano</h3>
              </div>
              <div class="card-big-stat">
                <strong>${fmtNum(movies.moviesCount)}</strong>
                <span>+${fmtNum(movies.seriesCount)} séries</span>
              </div>
            </div>
            <div class="card-visual">
              ${hasTrakt ? `
                <div class="steam-meta-row">
                  <span>${fmtNum(traktData.totalEpisodes || 0)} eps • ${fmtNum(traktData.totalMovies || 0)} filmes</span>
                  <span class="mono">${fmtNum(movies.hoursWatched)}h</span>
                </div>
              ` : ""}

                ${featuredCovers.length ? `
                <div class="trakt-card-covers">
                  ${featuredCovers.map((it) => `
                    <div class="trakt-card-cover-item" title="${esc(it.title)}${it.sub ? " • " + esc(it.sub) : ""}">
                      <img src="${esc(it.poster)}"
                           data-fb="${esc(steamPlaceholderUri(it.title))}"
                           alt="${esc(it.title)}"
                           loading="lazy" referrerpolicy="no-referrer"
                           onerror="if(!this.dataset.done){this.dataset.done='1';this.src=this.dataset.fb;}" />
                    </div>
                  `).join("")}
                </div>
              ` : ""}

              <div class="ticket-box">
                <div style="display:flex;justify-content:space-between;font-family:var(--font-mono);font-size:10px;color:#fca5a5;">
                  <span>ADMIT ONE • VIP</span><span>${fmtNum(movies.hoursWatched)}h</span>
                </div>
                <div>
                  <div style="font-size:9.5px;font-family:var(--font-mono);text-transform:uppercase;letter-spacing:0.06em;color:var(--text-muted);">📺 Série mais assistida</div>
                  <div style="font-weight:700;font-size:14.5px;line-height:1.25;margin-top:2px;">
                    ${esc((traktTopShow && traktTopShow.title) || "—")}
                    ${traktTopShow && traktTopShow.episodes ? `<span style="font-weight:400;font-size:11px;color:var(--text-secondary);"> • ${fmtNum(traktTopShow.episodes)} eps</span>` : ""}
                  </div>
                </div>
                <div>
                  <div style="font-size:9.5px;font-family:var(--font-mono);text-transform:uppercase;letter-spacing:0.06em;color:var(--text-muted);">🎬 Último filme assistido</div>
                  <div style="font-weight:700;font-size:14.5px;line-height:1.25;margin-top:2px;">
                    ${esc((traktLastMovie && traktLastMovie.title) || "—")}
                    ${traktLastMovie && traktLastMovie.year ? `<span style="font-weight:400;font-size:11px;color:var(--text-secondary);"> (${esc(traktLastMovie.year)})</span>` : ""}
                    ${(traktLastMovie && movies.cinemaIds && movies.cinemaIds[String(traktLastMovie.traktId)]) ? `<span class="cinema-badge">🎟️ Cinema</span>` : ""}
                  </div>
                </div>
              </div>

                ${(() => {
                const movieCovers = getTraktFeaturedMovieItems(y.movies || {});
                if (!movieCovers.length) return "";
                return `
                  <div class="trakt-movie-covers-block">
                    <div class="trakt-movie-covers-head">
                      <span class="card-tag" style="color:var(--cat-movies);">🎬 Capas de filmes</span>
                      <span class="help-txt">${movieCovers.length}/8 fixados</span>
                    </div>
                    <div class="steam-top-covers trakt-movie-covers-row">
                      ${movieCovers.map((mv) => `
                        <img class="steam-top-cover trakt-movie-cover"
                             src="${esc(mv.poster)}"
                             alt="${esc(mv.title)}"
                             title="${esc(mv.title)}${mv.year ? " (" + esc(mv.year) + ")" : ""} • ${fmtNum(mv.watches)}x"
                             loading="lazy" referrerpolicy="no-referrer"
                             onerror="this.style.display='none'" />
                      `).join("")}
                    </div>
                  </div>
                `;
              })()}

              <div style="display:flex;gap:6px;margin-top:4px;" onclick="event.stopPropagation()">
                <input type="text" id="traktUserInputCard" class="input"
                       style="flex:1;padding:6px 8px;font-size:12px;"
                       placeholder="Usuário Trakt (ex.: rjnegreiros)..."
                       value="${esc(movies.traktUsername || localStorage.getItem(TRAKT_USER_KEY) || "")}"
                       onclick="event.stopPropagation()" />
                <button type="button" class="btn btn-sm btn-primary"
                        onclick="event.stopPropagation(); syncTraktHistoryFromWorker(document.getElementById('traktUserInputCard').value, '${esc(appState.activeYear)}')">
                  Buscar
                </button>
              </div>
            </div>
            <div class="card-footer">
              <span class="highlight">${hasTrakt && traktFooterTitle ? `Top: ${esc(traktFooterTitle)}` : `${fmtNum(movies.hoursWatched)} horas de maratona`}</span>
              <span class="card-cta">DETALHES →</span>
            </div>
          </article>
        `);
      }

      // 3. ANIMES & MANGÁS (MyAnimeList)
            if (match("telas") || match("leitura")) {
              const mal = y.mal && typeof y.mal === "object" ? y.mal : {};
              const malAnime = Array.isArray(mal.anime) ? mal.anime : [];
              const malManga = Array.isArray(mal.manga) ? mal.manga : [];
              const malTotal = malAnime.length + malManga.length;
              const malEps = malAnime.reduce((s, it) => s + (Number(it.progress) || 0), 0);
              const malChaps = malManga.reduce((s, it) => s + (Number(it.progress) || 0), 0);
              const malTop = [...malAnime, ...malManga]
                .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))[0];
              const malFooterText = mal.username
                ? (malTop ? `Top: ${esc(malTop.title)}` : `@${esc(mal.username)} • Sem obras filtradas`)
                : "Conecte seu perfil do MyAnimeList";

              cards.push(`
                <article class="cat-card card-anime span-6" data-cat="anime" style="--cat-accent:var(--cat-anime);">
                  <div class="card-head">
                    <div>
                      <div class="card-tag">⚡ Animes & Mangás</div>
                      <h3 class="card-title">MyAnimeList</h3>
                    </div>
                    <div class="card-big-stat"><strong>${fmtNum(malTotal)}</strong><span>${fmtNum(malEps)} ep • ${fmtNum(malChaps)} cap</span></div>
                  </div>
                  <div class="card-visual">
                    ${MalTracker.buildCardContentHtml(y.mal)}
                  </div>
                  <div class="card-footer"><span class="highlight">${malFooterText}</span><span class="card-cta">VER →</span></div>
                </article>
              `);
            }

      // 5. STEAM
      if (match("games")) {
        const mix = y.steam.releaseMix || null;
        const mixTotal = mix ? (num(mix.newReleases) + num(mix.recentReleases) + num(mix.classicReleases)) : 0;
        const mixPct = (v) => mixTotal ? Math.round((num(v) / mixTotal) * 100) : 0;

        const comm = y.steam.community || null;
        const pills = [];
        if (comm) {
          if (comm.screenshotsShared != null) pills.push(`📸 <strong>${fmtNum(comm.screenshotsShared)}</strong> prints`);
          if (comm.writtenReviews != null)    pills.push(`✍️ <strong>${fmtNum(comm.writtenReviews)}</strong> análises`);
          if (comm.friendsAdded != null)      pills.push(`👥 <strong>${fmtNum(comm.friendsAdded)}</strong> amigos`);
          if (comm.giftsSent != null)         pills.push(`🎁 <strong>${fmtNum(comm.giftsSent)}</strong> presentes`);
          if (comm.badgesEarned != null)      pills.push(`🏅 <strong>${fmtNum(comm.badgesEarned)}</strong> badges`);
          if (comm.forumPosts != null)        pills.push(`💬 <strong>${fmtNum(comm.forumPosts)}</strong> posts`);
        }

        const gamesCount = y.steam.gamesPlayed != null ? fmtNum(y.steam.gamesPlayed) : "—";
        const extraAch = y.steam.rareAchievements ? ` • ${fmtNum(y.steam.rareAchievements)} raras` : "";

        const streakDays = y.steam.streakDays != null ? num(y.steam.streakDays) : 0;
        let streakSub = "";
        if (streakDays > 0) {
          const parts = [];
          if (y.steam.streakStart) {
            try {
              const d = new Date(y.steam.streakStart * 1000);
              parts.push("desde " + d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" }));
            } catch (_) {}
          }
          if (y.steam.streakGamesCount) parts.push(num(y.steam.streakGamesCount) + " jogos diferentes");
          streakSub = parts.join(" • ");
        }

        const topCovers = (y.steam.items || []).slice(0, 6);

        cards.push(`
          <article class="cat-card span-6" data-cat="steam" style="--cat-accent:var(--cat-steam);">
            <div class="card-head">
              <div>
                <div class="card-tag">🖥 Steam (PC)</div>
                <h3 class="card-title">Atividade Steam</h3>
              </div>
              <div class="card-big-stat">
                <strong>${fmtNum(y.steam.hours)}h</strong>
                <span>${fmtNum(y.steam.achievements)} conquistas${esc(extraAch)}</span>
              </div>
            </div>
            <div class="card-visual">
              ${y.steam.monthlySeconds ? `<div>${buildMonthlyBarsHtml(y.steam.monthlySeconds)}</div>` : ""}

              ${streakDays > 0 ? `
                <div class="steam-streak-banner">
                  <div class="steam-streak-fire">🔥</div>
                  <div class="steam-streak-info">
                    <strong>${fmtNum(streakDays)} dias seguidos</strong>
                    <span>${streakSub ? esc(streakSub) : "Maior sequência do ano"}</span>
                  </div>
                </div>
              ` : ""}

              ${topCovers.length ? `
                <div class="steam-top-covers">
                  ${topCovers.map(g => `
                    <img class="steam-top-cover"
                         src="${steamCoverUrl(g.appid)}"
                         data-fb="${steamCoverFallback(g.appid)}"
                         alt="${esc(g.title || ("Jogo #" + g.appid))}"
                         title="${esc(g.title || ("Jogo #" + g.appid))} • ${fmtNum(g.hours)}h"
                         loading="lazy" decoding="async" referrerpolicy="no-referrer"
                         onerror="if(!this.dataset.done){this.dataset.done='1';this.src=this.dataset.fb;}else{this.style.display='none';}" />
                  `).join("")}
                </div>
              ` : ""}

              <div class="steam-meta-row">
                <span>${gamesCount} jogos</span>
                <span class="mono">${esc(y.steam.inputSetup || "Teclado & Mouse")}</span>
              </div>

              ${mixTotal ? `
                <div>
                  <div class="steam-release-bar" title="Novos: ${num(mix.newReleases)} • Recentes: ${num(mix.recentReleases)} • Clássicos: ${num(mix.classicReleases)}">
                    <span class="steam-release-seg steam-release-new" style="width:${mixPct(mix.newReleases)}%"></span>
                    <span class="steam-release-seg steam-release-recent" style="width:${mixPct(mix.recentReleases)}%"></span>
                    <span class="steam-release-seg steam-release-classic" style="width:${mixPct(mix.classicReleases)}%"></span>
                  </div>
                  <div class="steam-release-legend">
                    <span>🔵 Novos ${num(mix.newReleases)}</span>
                    <span>🟢 Recentes ${num(mix.recentReleases)}</span>
                    <span>🟠 Clássicos ${num(mix.classicReleases)}</span>
                  </div>
                </div>
              ` : ""}

              ${pills.length ? `
                <div class="steam-community-pills">${pills.map((p) => `<span class="steam-mini-pill">${p}</span>`).join("")}</div>
              ` : ""}

              <div style="display:flex;gap:6px;margin-top:4px;" onclick="event.stopPropagation()">
                <input type="text" id="steamReplayInput" class="input"
                       style="flex:1;padding:6px 8px;font-size:12px;"
                       placeholder="Cole o link do Replay ou SteamID..."
                       onclick="event.stopPropagation()" />
                <button type="button" class="btn btn-sm btn-primary"
                        onclick="event.stopPropagation(); syncSteamReplayFromWorker(document.getElementById('steamReplayInput').value)">
                  Buscar
                </button>
              </div>
            </div>
            <div class="card-footer">
              <span class="highlight">Mais jogado: ${esc(y.steam.topGame)}</span>
              <span class="card-cta">BIBLIOTECA →</span>
            </div>
          </article>
        `);
      }

      // 6. XBOX
      if (match("games")) {
        const x = y.xbox || {};
        const items = Array.isArray(x.items) ? x.items : [];
        const topCovers = getXboxFeaturedItems(y);

        cards.push(`
          <article class="cat-card span-4" data-cat="xbox" style="--cat-accent:var(--cat-xbox);">
            <div class="card-head">
              <div>
                <div class="card-tag">🎮 Xbox</div>
                <h3 class="card-title">Gamerscore</h3>
              </div>
              <div class="card-big-stat">
                <strong>+${fmtNum(x.gamerscoreYear)}</strong>
                <span>${fmtNum(x.achievements)} conquistas</span>
              </div>
            </div>
            <div class="card-visual">
              <div class="xbox-stats-row">
                <div><strong>${fmtNum(x.gamerscoreTotal || 0)}</strong> GS totais</div>
                <div>${fmtNum(x.gamesPlayed || items.length || 0)} jogos • ${x.gamertag ? "@" + esc(x.gamertag) : "sem gamertag"}</div>
              </div>

              ${topCovers.length ? `
                <div class="steam-top-covers xbox-covers-row">
                  ${topCovers.map((g) => g.cover ? `
                    <img class="xbox-game-cover"
                         src="${esc(g.cover)}"
                         alt="${esc(g.title || "")}"
                         title="${esc(g.title || "")} • ${fmtNum(g.gs)} GS"
                         loading="lazy" referrerpolicy="no-referrer"
                         onerror="this.style.display='none'" />
                  ` : "").join("")}
                </div>
              ` : ""}

              <div style="display:flex;gap:6px;margin-top:4px;" onclick="event.stopPropagation()">
                <input type="text" id="xboxGamertagInputCard" class="input"
                       style="flex:1;padding:6px 8px;font-size:12px;"
                       placeholder="Gamertag ou XUID..."
                       value="${esc(x.gamertag || localStorage.getItem(XBOX_GAMERTAG_KEY) || "")}"
                       onclick="event.stopPropagation()" />
                <button type="button" class="btn btn-sm btn-primary"
                        onclick="event.stopPropagation(); syncXboxFromWorker(document.getElementById('xboxGamertagInputCard').value)">
                  Buscar
                </button>
              </div>
            </div>
            <div class="card-footer">
              <span class="highlight">Mais jogado: ${esc(x.topGame || "—")}</span>
              <span class="card-cta">DETALHES →</span>
            </div>
          </article>
        `);
      }

      // 7. YOUTUBE MUSIC
      if (match("musica")) {
        const mu = y.music || {};
        const hasYt = Boolean(mu.ytmSyncedAt);
        const topArtists = Array.isArray(mu.topArtists) ? mu.topArtists.slice(0, 5) : [];
        const pendingCount = Array.isArray(mu.unresolvedUploads) ? mu.unresolvedUploads.length : 0;

        cards.push(`
          <article class="cat-card span-4" data-cat="music" style="--cat-accent:var(--cat-music);">
            <div class="card-head">
              <div>
                <div class="card-tag">
                  🎵 YouTube Music
                  ${hasYt ? `<span style="margin-left:6px;padding:1px 6px;border-radius:999px;background:rgba(255,0,51,0.2);font-size:9px;border:1px solid rgba(255,0,51,0.45);">✨ TAKE-OUT</span>` : ""}
                </div>
                <h3 class="card-title">Trilha Sonora</h3>
              </div>
              <div class="card-big-stat">
                <strong>${fmtNum(mu.minutes)}m</strong>
                <span>${fmtNum(mu.songsCount)} músicas</span>
              </div>
            </div>
            <div class="card-visual">
              ${hasYt ? `
                <div class="steam-meta-row">
                  <span>${fmtNum(mu.ytmPlays || 0)} reproduções</span>
                  <span class="mono">${fmtNum(mu.ytmArtistsCount || 0)} artistas</span>
                </div>
                ${pendingCount ? `<div style="font-size:11px;color:#fcd34d;margin-top:6px;">⚠️ ${pendingCount} uploads sem título/artista</div>` : ""}
              ` : ""}

              ${topArtists.length ? `
                <div class="steam-top-covers">
                  ${topArtists.map((a) => a.cover ? `
                    <img class="steam-top-cover"
                         src="${esc(a.cover)}"
                         alt="${esc(a.name)}"
                         title="${esc(a.name)} • ${fmtNum(a.plays)} plays"
                         loading="lazy" referrerpolicy="no-referrer"
                         onerror="this.style.display='none'" />
                  ` : "").join("")}
                </div>
              ` : ""}

              <div class="audio-ctrl-row">
                <button type="button" class="play-vinyl-btn"
                        data-action="toggle-vinyl"
                        title="Tocar synth offline">${SynthPlayer.playing ? "⏸" : "▶"}</button>
                <div style="font-size:11.5px;color:var(--text-secondary);">
                  Top: <strong>${esc(mu.topArtist || "—")}</strong> • ${esc(mu.topSong || "—")}
                </div>
              </div>

              <div style="display:flex;gap:6px;margin-top:4px;" onclick="event.stopPropagation()">
                <label class="btn btn-sm" style="cursor:pointer;">
                  📤 Importar Takeout
                  <input class="hidden" type="file" accept=".json,.csv,application/json,text/csv" multiple
                         onchange="importYtMusicTakeout(this.files); this.value='';" />
                </label>
              </div>
            </div>
            <div class="card-footer">
              <span class="highlight">${pendingCount ? `⚠️ ${pendingCount} uploads pendentes` : (hasYt ? "Histórico real importado" : "Importe seu watch-history.json")}</span>
            </div>
          </article>
        `);
      }

      // 8. GOOGLE PHOTOS
      if (match("memorias")) {
        const photos = y.photos.items || [];
        const safeIdx = photos.length ? (activePolaroidIndex % photos.length) : 0;
        const pOrder = photos.length ? [
          photos[(safeIdx + 2) % photos.length],
          photos[(safeIdx + 1) % photos.length],
          photos[safeIdx]
        ] : [];
        cards.push(`
          <article class="cat-card span-4" data-cat="photos" style="--cat-accent:var(--cat-photos);">
            <div class="card-head">
              <div>
                <div class="card-tag">📸 Google Photos</div>
                <h3 class="card-title">Memórias em Polaroid</h3>
              </div>
            </div>

          ${PolaroidAlbum.buildCardContentHtml(y.photos)}

            <div class="card-footer"><span class="highlight">${esc(y.photos.favoriteAlbum)}</span><span class="card-cta">GALERIA →</span></div>
          </article>
        `);
      }

      grid.innerHTML = cards.join("");
      renderCoverCloud(y);

      // Atualiza estado ativo dos filtros
      document.querySelectorAll(".filter-pill").forEach((b) => {
        b.classList.toggle("active", b.dataset.filter === prefs.filter);
      });
    }

    /* =====================================================================
       MODAL DE DETALHES (COM 3 ABAS NO YOUTUBE MUSIC & MODO WEBTOON)
       ===================================================================== */
    function buildMonthlyBarsSvg(values, color) {
      const months = ["J","F","M","A","M","J","J","A","S","O","N","D"];
      const max = Math.max(...values, 1);
      const w = 520, h = 148, bw = 28, gap = 14;
      const bars = values.map((v, i) => {
        const bh = Math.max(6, Math.round((v / max) * 102));
        const x = 16 + i * (bw + gap);
        const y = 118 - bh;
        return `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="6" fill="${color}" fill-opacity="${0.45 + (v / max) * 0.55}"/>` +
          `<text x="${x + bw / 2}" y="138" text-anchor="middle" font-size="11" fill="#94a3b8" font-family="monospace">${months[i]}</text>` +
          `<text x="${x + bw / 2}" y="${y - 5}" text-anchor="middle" font-size="9.5" fill="#e2e8f0" font-family="monospace">${v >= 1000 ? (v / 1000).toFixed(1) + "k" : v}</text>`;
      }).join("");
      return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;background:rgba(0,0,0,0.22);border:1px solid var(--border-subtle);border-radius:12px;">${bars}</svg>`;
    }

    function openDetailModal(cat) {
      currentDetailCat = cat;
      const y = getYearData();
      const tagEl = document.getElementById("detailCatTag");
      const titleEl = document.getElementById("detailTitle");
      const bodyEl = document.getElementById("detailBody");

      const metaMap = {
        books: { tag: "📚 LIVROS", title: `Estante Literária ${appState.activeYear}`, color: "var(--cat-books)" },
        movies: { tag: "🎬 FILMES & SÉRIES", title: `Arquivo Audiovisual ${appState.activeYear}`, color: "var(--cat-movies)" },
        anime: { tag: "⚡ ANIMES", title: `Temporadas & Openings ${appState.activeYear}`, color: "var(--cat-anime)" },
        manga: { tag: "📖 MANGÁS & WEBTOONS", title: `Painéis & Scroll Vertical ${appState.activeYear}`, color: "var(--cat-manga)" },
        steam: { tag: "🖥 STEAM (PC)", title: `Biblioteca & Horas ${appState.activeYear}`, color: "var(--cat-steam)" },
        xbox: { tag: "🎮 XBOX", title: `Gamerscore & Game Pass ${appState.activeYear}`, color: "var(--cat-xbox)" },
        music: { tag: "🎵 YOUTUBE MUSIC", title: `Recap Musical ${appState.activeYear}`, color: "var(--cat-music)" },
        photos: { tag: "📸 GOOGLE PHOTOS", title: `Galeria Polaroid ${appState.activeYear}`, color: "var(--cat-photos)" }
      };
      const meta = metaMap[cat] || metaMap.books;
      tagEl.textContent = meta.tag;
      tagEl.style.color = meta.color;
      titleEl.textContent = meta.title;

      if (cat === "books") {
        bodyEl.innerHTML = `
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;">
            <div class="kpi"><div class="kpi-val">${fmtNum(y.books.count)}</div><div class="kpi-lbl">Livros lidos</div></div>
            <div class="kpi"><div class="kpi-val">${fmtNum(y.books.pages)}</div><div class="kpi-lbl">Páginas totais</div></div>
            <div class="kpi"><div class="kpi-val">${fmtNum(y.books.goal)}</div><div class="kpi-lbl">Meta anual</div></div>
          </div>
          <div style="padding:14px;border-left:4px solid var(--cat-books);background:var(--bg-glass);border-radius:0 12px 12px 0;font-style:italic;color:var(--text-secondary);">“${esc(y.books.quote)}”</div>
          <div class="rank-list">
            ${(y.books.items || []).map((b, i) => {
              const coverSrc = resolveBookCover(b);
              const fallbackSrc = svgDataUri(b.title || "Livro", b.author || "Skoob", b.color || "#7c3f1d", "#1e293b", "📚");
              return `
                <div class="rank-item">
                  <div class="rank-num" style="background:${esc(b.color || "#c27d28")};color:#fff;">${i + 1}</div>
                  <img src="${esc(coverSrc)}" data-fallback="${esc(fallbackSrc)}" alt="${esc(b.title)}" referrerpolicy="no-referrer"
                    style="width:36px;height:52px;object-fit:cover;border-radius:5px;flex-shrink:0;"
                    onerror="if(!this.dataset.done){this.dataset.done='1';this.src=this.dataset.fallback;}" />
                  <div class="rank-main"><strong>${esc(b.title)}</strong><span>${esc(b.author || "Autor não informado")}</span></div>
                  <div class="rank-right">${fmtNum(b.pages)} p. • ★ ${esc(b.rating)}</div>
                </div>
              `;
            }).join("")}
          </div>
        `;
      } else if (cat === "movies") {
        bodyEl.innerHTML = buildTraktDetailHtml(y.movies);
      } else if (cat === "anime") {
        document.getElementById("detailBody").innerHTML = MalTracker.buildDetailHtml(y.mal);
      } else if (cat === "steam") {
        bodyEl.innerHTML = buildSteamDetailHtml(y.steam);
      } else if (cat === "xbox") {
        bodyEl.innerHTML = buildXboxDetailHtml(y.xbox);
      } else if (cat === "music") {
        bodyEl.innerHTML = buildYtMusicDetailHtml(y.music);
      } else if (cat === "photos") {
        document.getElementById("detailBody").innerHTML = PolaroidAlbum.buildDetailHtml(y.photos);
      }

      openModal("detailModal");
    }

    /* =====================================================================
       EDITOR CMS LOCAL (TODAS AS 8 CATEGORIAS + BACKUP JSON)
       ===================================================================== */
    const CMS_TABS = [
      { id: "profile", label: "Perfil" },
      { id: "books", label: "Livros" },
      { id: "movies", label: "Filmes" },
      { id: "anime", label: "Animes" },
      { id: "manga", label: "Mangás" },
      { id: "steam", label: "Steam" },
      { id: "xbox", label: "Xbox" },
      { id: "music", label: "YouTube Music" },
      { id: "photos", label: "Fotos" }
    ];

    function openCmsModal(tabId) {
      activeCmsTab = tabId || activeCmsTab || "profile";
      cmsDraftYear = JSON.parse(JSON.stringify(getYearData()));
      document.getElementById("cmsYearLabel").textContent = appState.activeYear;
      renderCms();
      openModal("cmsModal");
    }

    function fieldHtml(id, label, val, type = "text", full = false, help = "") {
      return `<div class="form-group${full ? " full" : ""}">
        <label for="${id}">${label}</label>
        <input id="${id}" data-cms-field="${id}" type="${type}" class="input" value="${esc(val)}" />
        ${help ? `<span class="help-txt">${help}</span>` : ""}
      </div>`;
    }

    function textareaHtml(id, label, val, help = "", rows = 5) {
      return `<div class="form-group full">
        <label for="${id}">${label}</label>
        <textarea id="${id}" data-cms-field="${id}" class="textarea mono" style="min-height:${rows * 22}px;">${esc(val)}</textarea>
        ${help ? `<span class="help-txt">${help}</span>` : ""}
      </div>`;
    }

    function commitActiveCmsTabToDraft() {
      if (!cmsDraftYear) return;
      const g = (id) => {
        const el = document.getElementById(id);
        return el ? el.value : undefined;
      };
      const tryJson = (id, fallback) => {
        const v = g(id);
        if (v === undefined) return fallback;
        try { return JSON.parse(v); } catch (e) { throw new Error(`JSON inválido no campo "${id}".`); }
      };

      const d = cmsDraftYear;
      if (activeCmsTab === "profile") {
        d.profile.name = g("f_p_name") ?? d.profile.name;
        d.profile.handle = g("f_p_handle") ?? d.profile.handle;
        d.profile.tagline = g("f_p_tagline") ?? d.profile.tagline;
        d.profile.bio = g("f_p_bio") ?? d.profile.bio;
      } else if (activeCmsTab === "books") {
        d.books.count = num(g("f_b_count"), d.books.count);
        d.books.pages = num(g("f_b_pages"), d.books.pages);
        d.books.goal = num(g("f_b_goal"), d.books.goal);
        d.books.topTitle = g("f_b_top") ?? d.books.topTitle;
        d.books.quote = g("f_b_quote") ?? d.books.quote;
        d.books.items = tryJson("f_b_items", d.books.items);
      } else if (activeCmsTab === "movies") {
        d.movies.moviesCount = num(g("f_m_movies"), d.movies.moviesCount);
        d.movies.seriesCount = num(g("f_m_series"), d.movies.seriesCount);
        d.movies.hoursWatched = num(g("f_m_hours"), d.movies.hoursWatched);
        d.movies.topTitle = g("f_m_top") ?? d.movies.topTitle;
        d.movies.spoilerNote = g("f_m_spoiler") ?? d.movies.spoilerNote;
        d.movies.items = tryJson("f_m_items", d.movies.items);
      } else if (activeCmsTab === "anime") {
        d.anime.count = num(g("f_a_count"), d.anime.count);
        d.anime.episodes = num(g("f_a_eps"), d.anime.episodes);
        d.anime.topTitle = g("f_a_top") ?? d.anime.topTitle;
        d.anime.topOp = g("f_a_op") ?? d.anime.topOp;
        d.anime.seasons = {
          Inverno: num(g("f_a_inv"), 0), Primavera: num(g("f_a_pri"), 0),
          Verão: num(g("f_a_ver"), 0), Outono: num(g("f_a_out"), 0)
        };
        d.anime.items = tryJson("f_a_items", d.anime.items);
      } else if (activeCmsTab === "manga") {
        d.manga.count = num(g("f_mg_count"), d.manga.count);
        d.manga.chapters = num(g("f_mg_ch"), d.manga.chapters);
        d.manga.topTitle = g("f_mg_top") ?? d.manga.topTitle;
        d.manga.items = tryJson("f_mg_items", d.manga.items);
      } else if (activeCmsTab === "steam") {
        d.steam.hours = num(g("f_st_hours"), d.steam.hours);
        d.steam.gamesPlayed = num(g("f_st_games"), d.steam.gamesPlayed);
        d.steam.completed = num(g("f_st_comp"), d.steam.completed);
        d.steam.achievements = num(g("f_st_ach"), d.steam.achievements);
        d.steam.topGame = g("f_st_top") ?? d.steam.topGame;
        d.steam.inputSetup = g("f_st_input") ?? d.steam.inputSetup;
        d.steam.items = tryJson("f_st_items", d.steam.items);
      } else if (activeCmsTab === "xbox") {
        d.xbox.gamerscoreYear = num(g("f_xb_gs"), d.xbox.gamerscoreYear);
        d.xbox.gamerscoreGoal = num(g("f_xb_goal"), d.xbox.gamerscoreGoal);
        d.xbox.achievements = num(g("f_xb_ach"), d.xbox.achievements);
        d.xbox.gamePassTried = num(g("f_xb_gp"), d.xbox.gamePassTried);
        d.xbox.topGame = g("f_xb_top") ?? d.xbox.topGame;
        d.xbox.rareAchievement = g("f_xb_rare") ?? d.xbox.rareAchievement;
        d.xbox.items = tryJson("f_xb_items", d.xbox.items);
      } else if (activeCmsTab === "music") {
        d.music.minutes = num(g("f_mu_min"), d.music.minutes);
        d.music.songsCount = num(g("f_mu_songs"), d.music.songsCount);
        d.music.vibe = g("f_mu_vibe") ?? d.music.vibe;
        d.music.topArtist = g("f_mu_artist") ?? d.music.topArtist;
        d.music.topSong = g("f_mu_song") ?? d.music.topSong;
        d.music.playlistUrl = g("f_mu_pl") ?? d.music.playlistUrl;
        d.music.monthlyMinutes = tryJson("f_mu_monthly", d.music.monthlyMinutes);
        d.music.topSongs = tryJson("f_mu_topSongs", d.music.topSongs);
        d.music.topArtists = tryJson("f_mu_topArtists", d.music.topArtists);
      } else if (activeCmsTab === "photos") {
        d.photos.total = num(g("f_ph_total"), d.photos.total);
        d.photos.topLocation = g("f_ph_loc") ?? d.photos.topLocation;
        d.photos.favoriteAlbum = g("f_ph_alb") ?? d.photos.favoriteAlbum;
        d.photos.monthly = tryJson("f_ph_monthly", d.photos.monthly);
        d.photos.items = tryJson("f_ph_items", d.photos.items);
      }
    }

    function renderCms() {
      const tabsEl = document.getElementById("cmsTabs");
      tabsEl.innerHTML = CMS_TABS.map((t) =>
        `<button type="button" class="tab-btn ${t.id === activeCmsTab ? "active" : ""}" data-cmstab="${t.id}">${t.label}</button>`
      ).join("");
      tabsEl.querySelectorAll("[data-cmstab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          try {
            commitActiveCmsTabToDraft();
            activeCmsTab = btn.dataset.cmstab;
            renderCms();
          } catch (e) {
            showToast(e.message, 4000);
          }
        });
      });

      const d = cmsDraftYear;
      const host = document.getElementById("cmsContent");
      let html = `<div class="form-grid">`;
      if (activeCmsTab === "profile") {
        html += fieldHtml("f_p_name", "Nome exibido", d.profile.name) +
          fieldHtml("f_p_handle", "Usuário (@)", d.profile.handle) +
          fieldHtml("f_p_tagline", "Selo da temporada", d.profile.tagline, "text", true) +
          textareaHtml("f_p_bio", "Bio curta", d.profile.bio, "", 2);
      } else if (activeCmsTab === "books") {
        html += fieldHtml("f_b_count", "Livros lidos", d.books.count, "number") +
          fieldHtml("f_b_pages", "Páginas totais", d.books.pages, "number") +
          fieldHtml("f_b_goal", "Meta anual", d.books.goal, "number") +
          fieldHtml("f_b_top", "Livro destaque", d.books.topTitle) +
          textareaHtml("f_b_quote", "Citação favorita", d.books.quote, "", 2) +
          textareaHtml("f_b_items", "Lista de livros (JSON)", JSON.stringify(d.books.items, null, 2), "Campos: title, author, pages, rating, color", 6);
      } else if (activeCmsTab === "movies") {
        html += fieldHtml("f_m_movies", "Qtd. Filmes", d.movies.moviesCount, "number") +
          fieldHtml("f_m_series", "Qtd. Séries", d.movies.seriesCount, "number") +
          fieldHtml("f_m_hours", "Horas assistidas", d.movies.hoursWatched, "number") +
          fieldHtml("f_m_top", "Destaque IMAX", d.movies.topTitle) +
          textareaHtml("f_m_spoiler", "Nota com spoiler (oculta por blur)", d.movies.spoilerNote, "", 2) +
          textareaHtml("f_m_items", "Lista (JSON)", JSON.stringify(d.movies.items, null, 2), "Campos: title, type, rating, note", 6);
      } else if (activeCmsTab === "anime") {
        html += fieldHtml("f_a_count", "Animes vistos", d.anime.count, "number") +
          fieldHtml("f_a_eps", "Episódios totais", d.anime.episodes, "number") +
          fieldHtml("f_a_top", "Anime destaque", d.anime.topTitle) +
          fieldHtml("f_a_op", "Opening favorita", d.anime.topOp) +
          fieldHtml("f_a_inv", "Inverno", d.anime.seasons.Inverno, "number") +
          fieldHtml("f_a_pri", "Primavera", d.anime.seasons.Primavera, "number") +
          fieldHtml("f_a_ver", "Verão", d.anime.seasons.Verão, "number") +
          fieldHtml("f_a_out", "Outono", d.anime.seasons.Outono, "number") +
          textareaHtml("f_a_items", "Lista de animes (JSON)", JSON.stringify(d.anime.items, null, 2), "Campos: title, episodes, studio, rating", 5);
      } else if (activeCmsTab === "manga") {
        html += fieldHtml("f_mg_count", "Obras lidas", d.manga.count, "number") +
          fieldHtml("f_mg_ch", "Capítulos totais", d.manga.chapters, "number") +
          fieldHtml("f_mg_top", "Obra destaque", d.manga.topTitle, "text", true) +
          textareaHtml("f_mg_items", "Lista (JSON)", JSON.stringify(d.manga.items, null, 2), "Campos: title, format, chapters, status, panelNote", 6);
      } else if (activeCmsTab === "steam") {
        html += fieldHtml("f_st_hours", "Horas jogadas", d.steam.hours, "number") +
          fieldHtml("f_st_games", "Jogos jogados", d.steam.gamesPlayed, "number") +
          fieldHtml("f_st_comp", "Finalizados", d.steam.completed, "number") +
          fieldHtml("f_st_ach", "Conquistas", d.steam.achievements, "number") +
          fieldHtml("f_st_top", "Jogo mais jogado", d.steam.topGame) +
          fieldHtml("f_st_input", "Setup de controle", d.steam.inputSetup) +
          textareaHtml("f_st_items", "Lista de jogos Steam (JSON)", JSON.stringify(d.steam.items, null, 2), "Campos: title, hours, achievements, status", 5);
      } else if (activeCmsTab === "xbox") {
        html += fieldHtml("f_xb_gs", "Gamerscore ganho no ano", d.xbox.gamerscoreYear, "number") +
          fieldHtml("f_xb_goal", "Meta de Gamerscore", d.xbox.gamerscoreGoal, "number") +
          fieldHtml("f_xb_ach", "Conquistas", d.xbox.achievements, "number") +
          fieldHtml("f_xb_gp", "Jogos Game Pass", d.xbox.gamePassTried, "number") +
          fieldHtml("f_xb_top", "Jogo destaque", d.xbox.topGame) +
          fieldHtml("f_xb_rare", "Conquista mais rara", d.xbox.rareAchievement) +
          textareaHtml("f_xb_items", "Lista de jogos Xbox (JSON)", JSON.stringify(d.xbox.items, null, 2), "Campos: title, gs, hours, status", 5);
      } else if (activeCmsTab === "music") {
        html += fieldHtml("f_mu_min", "Minutos ouvidos", d.music.minutes, "number") +
          fieldHtml("f_mu_songs", "Faixas distintas", d.music.songsCount, "number") +
          fieldHtml("f_mu_artist", "Artista #1", d.music.topArtist) +
          fieldHtml("f_mu_song", "Música #1", d.music.topSong) +
          fieldHtml("f_mu_vibe", "Vibe musical", d.music.vibe) +
          fieldHtml("f_mu_pl", "URL Playlist YouTube Music", d.music.playlistUrl, "url", false, "Use ?list=PL... para embed automático.") +
          textareaHtml("f_mu_monthly", "Minutos Jan–Dez (12 números JSON)", JSON.stringify(d.music.monthlyMinutes), "", 2) +
          textareaHtml("f_mu_topSongs", "Top 5 Músicas (JSON)", JSON.stringify(d.music.topSongs, null, 2), "Campos: title, artist, plays", 4) +
          textareaHtml("f_mu_topArtists", "Top 5 Artistas (JSON)", JSON.stringify(d.music.topArtists, null, 2), "Campos: name, minutes, genre", 4);
      } else if (activeCmsTab === "photos") {
        html += fieldHtml("f_ph_total", "Total de fotos no ano", d.photos.total, "number") +
          fieldHtml("f_ph_loc", "Local favorito", d.photos.topLocation) +
          fieldHtml("f_ph_alb", "Álbum destaque", d.photos.favoriteAlbum, "text", true) +
          `<div class="form-group full">
            <label>Adicionar foto local ao álbum (redimensionada p/ manter backup leve)</label>
            <input type="file" id="photoUploadInput" accept="image/*" class="input" />
          </div>` +
          textareaHtml("f_ph_monthly", "Fotos por mês Jan–Dez (12 números JSON)", JSON.stringify(d.photos.monthly), "", 2) +
          textareaHtml("f_ph_items", "Polaroids (JSON)", JSON.stringify(d.photos.items, null, 2), "Campos: title, date, location, url", 5);
      }
      html += `</div>`;
      host.innerHTML = html;

      document.getElementById("photoUploadInput")?.addEventListener("change", (ev) => {
        const file = ev.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          const img = new Image();
          img.onload = () => {
            const canvas = document.createElement("canvas");
            const maxW = 540;
            const scale = Math.min(1, maxW / img.width);
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
            const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
            cmsDraftYear.photos.items.unshift({
              title: file.name.replace(/\.[^.]+$/, "").slice(0, 32),
              date: new Date().toISOString().slice(0, 10),
              location: cmsDraftYear.photos.topLocation || "Memória",
              url: dataUrl
            });
            document.getElementById("f_ph_items").value = JSON.stringify(cmsDraftYear.photos.items, null, 2);
            showToast("Foto adicionada! Clique em Salvar Alterações.");
          };
          img.src = reader.result;
        };
        reader.readAsDataURL(file);
      });
    }

    /* =====================================================================
       STORIES WRAPPED (11 SLIDES + CONFETTI CANVAS)
       ===================================================================== */
    let storyIdx = 0;
    let storyPaused = false;
    let storyProgress = 0;
    let storyTimer = null;
    let currentSlides = [];

    function buildSlides() {
      const y = getYearData();
      const rpg = computeRpg(y);
      return [
        { bg: "linear-gradient(155deg,#1e1b4b,#07090f)", kicker: `NEXUS ${appState.activeYear}`, emoji: "🌌", title: `Sua Retrospectiva, ${y.profile.name}`, body: "8 universos em um único arquivo estelar. Pronto para a viagem?" },
        { bg: "linear-gradient(155deg,#3b0764,#0f172a)", kicker: "ARQUÉTIPO RPG", emoji: "🛡️", title: `Nível ${rpg.level} — ${rpg.archetype}`, body: `${fmtNum(rpg.xp)} XP acumulados em ${appState.activeYear} nos 8 eixos do seu radar.` },
        { bg: "linear-gradient(155deg,#451a03,#0b0f19)", kicker: "LIVROS", emoji: "📚", title: `${fmtNum(y.books.count)} livros & ${fmtNum(y.books.pages)} páginas`, body: `Destaque da estante: ${y.books.topTitle}.` },
        { bg: "linear-gradient(155deg,#450a0a,#0b0f19)", kicker: "FILMES & SÉRIES", emoji: "🎬", title: `${fmtNum(y.movies.moviesCount)} filmes e ${fmtNum(y.movies.seriesCount)} séries`, body: `${fmtNum(y.movies.hoursWatched)}h na tela. Sessão #1: ${y.movies.topTitle}.` },
        { bg: "linear-gradient(155deg,#2e1065,#0b0f19)", kicker: "ANIMES", emoji: "⚡", title: `${fmtNum(y.anime.episodes)} episódios assistidos`, body: `Top do ano: ${y.anime.topTitle} • OP: ${y.anime.topOp}.` },
        { bg: "linear-gradient(155deg,#083344,#0b0f19)", kicker: "MANGÁS & WEBTOONS", emoji: "📖", title: `${fmtNum(y.manga.chapters)} capítulos devorados`, body: `Em destaque: ${y.manga.topTitle} (com modo vertical!).` },
        { bg: "linear-gradient(155deg,#0c4a6e,#0b0f19)", kicker: "STEAM (PC)", emoji: "🖥️", title: `${fmtNum(y.steam.hours)} horas no PC`, body: `Vício oficial: ${y.steam.topGame} • ${fmtNum(y.steam.achievements)} conquistas.` },
        { bg: "linear-gradient(155deg,#052e16,#0b0f19)", kicker: "XBOX", emoji: "🎮", title: `+${fmtNum(y.xbox.gamerscoreYear)}G de Gamerscore`, body: `${y.xbox.rareAchievement}` },
        { bg: "linear-gradient(155deg,#7f1d1d,#2b0610)", kicker: "YOUTUBE MUSIC RECAP", emoji: "🎵", title: `${fmtNum(y.music.minutes)} minutos na sua trilha`, body: `Vibe: ${y.music.vibe}\n#1 Artista: ${y.music.topArtist} • #1 Música: ${y.music.topSong}` },
        { bg: "linear-gradient(155deg,#064e3b,#0b0f19)", kicker: "GOOGLE PHOTOS", emoji: "📸", title: `${fmtNum(y.photos.total)} memórias registradas`, body: `Principal cenário: ${y.photos.topLocation} • Álbum: ${y.photos.favoriteAlbum}.` },
        { bg: "linear-gradient(155deg,#312e81,#0f172a)", kicker: "FINAL ÉPICO", emoji: "🏆", title: `Fim da Temporada ${appState.activeYear}!`, body: "Continue salvando memórias na nuvem Google e prepare o próximo capítulo.", finale: true }
      ];
    }

    function renderStorySlide() {
      const s = currentSlides[storyIdx];
      const phone = document.getElementById("storyPhone");
      phone.style.background = s.bg;
      document.getElementById("storyBadge").textContent = s.kicker;
      document.getElementById("storyCounter").textContent = `${storyIdx + 1} / ${currentSlides.length}`;
      document.getElementById("storyContent").innerHTML = `
        <div style="font-size:66px;line-height:1;">${s.emoji}</div>
        <h2 style="margin:0;font-family:var(--font-display);font-size:30px;line-height:1.12;">${esc(s.title)}</h2>
        <p style="margin:0;font-size:15px;color:rgba(255,255,255,0.88);white-space:pre-line;max-width:340px;">${esc(s.body)}</p>
      `;
      document.getElementById("storyBars").innerHTML = currentSlides.map((_, i) => {
        const w = i < storyIdx ? 100 : (i === storyIdx ? storyProgress : 0);
        return `<div class="story-bar"><div class="story-bar-fill" style="width:${w}%;"></div></div>`;
      }).join("");
      if (s.finale) launchConfetti();
    }

    function startStories() {
      currentSlides = buildSlides();
      storyIdx = 0;
      storyProgress = 0;
      storyPaused = false;
      document.getElementById("storyPauseBtn").textContent = "⏸";
      document.getElementById("storiesOverlay").classList.add("open");
      renderStorySlide();
      clearInterval(storyTimer);
      storyTimer = setInterval(() => {
        if (storyPaused) return;
        storyProgress += 2;
        if (storyProgress >= 100) {
          storyProgress = 0;
          if (storyIdx < currentSlides.length - 1) {
            storyIdx++;
            renderStorySlide();
          } else {
            storyPaused = true;
            document.getElementById("storyPauseBtn").textContent = "▶";
          }
        }
        const fills = document.querySelectorAll("#storyBars .story-bar-fill");
        if (fills[storyIdx]) fills[storyIdx].style.width = storyProgress + "%";
      }, 95);
    }

    function stopStories() {
      clearInterval(storyTimer);
      storyTimer = null;
      document.getElementById("storiesOverlay").classList.remove("open");
    }

    /* CONFETTI CANVAS */
    let confettiAnim = null;
    function launchConfetti() {
      const canvas = document.getElementById("confettiCanvas");
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
      const colors = ["#7c3aed", "#06b6d4", "#ff0033", "#22c55e", "#f59e0b", "#ec4899"];
      const parts = Array.from({ length: 110 }, () => ({
        x: Math.random() * canvas.width,
        y: -20 - Math.random() * 200,
        r: 4 + Math.random() * 6,
        c: colors[Math.floor(Math.random() * colors.length)],
        vx: -2.2 + Math.random() * 4.4,
        vy: 2.8 + Math.random() * 4.2,
        rot: Math.random() * 360
      }));
      cancelAnimationFrame(confettiAnim);
      let frames = 0;
      const tick = () => {
        frames++;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        parts.forEach((p) => {
          p.x += p.vx; p.y += p.vy; p.rot += 5;
          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate((p.rot * Math.PI) / 180);
          ctx.fillStyle = p.c;
          ctx.fillRect(-p.r / 2, -p.r / 2, p.r, p.r * 0.6);
          ctx.restore();
        });
        if (frames < 170) confettiAnim = requestAnimationFrame(tick);
        else ctx.clearRect(0, 0, canvas.width, canvas.height);
      };
      confettiAnim = requestAnimationFrame(tick);
    }

    /* =====================================================================
       PÔSTER COLECIONÁVEL
       ===================================================================== */
    function openPosterModal() {
      const y = getYearData();
      const rpg = computeRpg(y);
      document.getElementById("posterYearTitle").textContent = appState.activeYear;
      document.getElementById("posterSheet").innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:flex-end;flex-wrap:wrap;gap:12px;border-bottom:1px solid rgba(255,255,255,0.14);padding-bottom:16px;">
          <div>
            <div class="mono" style="font-size:11px;color:var(--accent-alt);">NEXUS // EDIÇÃO DE COLECIONADOR</div>
            <h2 style="margin:4px 0 0;font-family:var(--font-display);font-size:32px;">${esc(y.profile.name)} — ${esc(appState.activeYear)}</h2>
          </div>
          <div style="text-align:right;">
            <div class="pill pill-accent">Nível ${rpg.level} • ${esc(rpg.archetype)}</div>
            <div class="mono" style="font-size:11px;color:#94a3b8;margin-top:6px;">${fmtNum(rpg.xp)} XP TOTAL</div>
          </div>
        </div>
        <div class="poster-grid">
          <div class="poster-tile" style="border-top:3px solid var(--cat-books);"><small style="color:var(--cat-books);">📚 Livros</small><strong>${fmtNum(y.books.count)}</strong><span>${fmtNum(y.books.pages)} págs • ${esc(y.books.topTitle)}</span></div>
          <div class="poster-tile" style="border-top:3px solid var(--cat-movies);"><small style="color:var(--cat-movies);">🎬 Filmes & Séries</small><strong>${fmtNum(y.movies.moviesCount)} / ${fmtNum(y.movies.seriesCount)}</strong><span>${fmtNum(y.movies.hoursWatched)}h • ${esc(y.movies.topTitle)}</span></div>
          <div class="poster-tile" style="border-top:3px solid var(--cat-anime);"><small style="color:var(--cat-anime);">⚡ Animes</small><strong>${fmtNum(y.anime.episodes)} eps</strong><span>${fmtNum(y.anime.count)} títulos • ${esc(y.anime.topTitle)}</span></div>
          <div class="poster-tile" style="border-top:3px solid var(--cat-manga);"><small style="color:var(--cat-manga);">📖 Mangás/Webtoons</small><strong>${fmtNum(y.manga.chapters)} cap</strong><span>${esc(y.manga.topTitle)}</span></div>
          <div class="poster-tile" style="border-top:3px solid var(--cat-steam);"><small style="color:var(--cat-steam);">🖥 Steam (PC)</small><strong>${fmtNum(y.steam.hours)}h</strong><span>${esc(y.steam.topGame)}</span></div>
          <div class="poster-tile" style="border-top:3px solid var(--cat-xbox);"><small style="color:var(--cat-xbox);">🎮 Xbox</small><strong>+${fmtNum(y.xbox.gamerscoreYear)}G</strong><span>${fmtNum(y.xbox.achievements)} conquistas</span></div>
          <div class="poster-tile" style="border-top:3px solid var(--cat-music);"><small style="color:var(--cat-music);">🎵 YouTube Music</small><strong>${fmtNum(y.music.minutes)}m</strong><span>${esc(y.music.topArtist)} — ${esc(y.music.topSong)}</span></div>
          <div class="poster-tile" style="border-top:3px solid var(--cat-photos);"><small style="color:var(--cat-photos);">📸 Google Photos</small><strong>${fmtNum(y.photos.total)}</strong><span>${esc(y.photos.topLocation)}</span></div>
        </div>
        <div class="mono" style="font-size:10.5px;color:#64748b;display:flex;justify-content:space-between;">
          <span>${esc(y.profile.handle)} • 8 Categorias Unificadas</span>
          <span>NEXUS-${esc(appState.activeYear)}</span>
        </div>
      `;
      openModal("posterModal");
    }

    /* =====================================================================
       BACKUP JSON & CLIPBOARD
       ===================================================================== */
    function exportJson() {
      const blob = new Blob([JSON.stringify(appState, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `nexus-retrospectiva-${appState.activeYear}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Backup JSON exportado!");
    }

    function copyText(text, successMsg) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => showToast(successMsg)).catch(() => fallbackCopy(text, successMsg));
      } else {
        fallbackCopy(text, successMsg);
      }
    }

    function fallbackCopy(text, successMsg) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); showToast(successMsg); } catch (e) { showToast("Não foi possível copiar."); }
      ta.remove();
    }

    /* =====================================================================
       KONAMI CODE EASTER EGG
       ===================================================================== */
    const KONAMI_SEQ = ["ArrowUp","ArrowUp","ArrowDown","ArrowDown","ArrowLeft","ArrowRight","ArrowLeft","ArrowRight","b","a"];
    let konamiBuf = [];
    function triggerKonami() {
      prefs.konamiUnlocked = true;
      savePrefs();
      document.body.classList.toggle("konami-crt");
      launchConfetti();
      renderHero();
      showToast("★ KONAMI CODE! Modo Arcade CRT alternado + insígnia desbloqueada!", 4500);
    }

    // =========================================================================
    // LOGIN COM GOOGLE + SINCRONIZAÇÃO AUTOMÁTICA GOOGLE DRIVE (appDataFolder)
    // =========================================================================
    (function () {
      const DEFAULT_GOOGLE_CLIENT_ID = "431915081949-v17jrkrplcf9u5bfi4shh2o4d8bm50op.apps.googleusercontent.com";
      const PREVIOUS_SHARED_GOOGLE_CLIENT_ID = "480791572199-9kj2fptc7dr803sq61opf9gq58rtemp7.apps.googleusercontent.com";
      const GITHUB_PAGES_URL = "https://rjnegreiros.github.io/Year-Review-Project/";

      const DRIVE_CLIENT_ID_KEY = "nexus_retrospectiva_google_oauth_client_id_v1";
      const USER_PROFILE_KEY = "nexus_retrospectiva_google_user_profile_v1";
      const GOOGLE_SESSION_KEY = "nexus_retrospectiva_google_session_v1";
      const LEGACY_CLOUD_CFG_KEY = "nexus_retrospectiva_cloud_cfg";
      const GSI_SCRIPT_URL = "https://accounts.google.com/gsi/client";
      const TOKEN_EXPIRY_MARGIN_MS = 15000;

      const GOOGLE_SCOPES = [
        "https://www.googleapis.com/auth/drive.appdata",
        "https://www.googleapis.com/auth/userinfo.profile",
        "https://www.googleapis.com/auth/userinfo.email"
      ].join(" ");

      const DRIVE_STATE_FILENAME = "nexus-retrospectiva-data.json";

      let tokenClient = null;
      let gsiScriptPromise = null;
      let accessToken = null;
      let accessTokenExpiresAt = 0;
      let driveFileId = null;
      let syncDebounceTimer = null;
      let isSyncing = false;
      let currentUser = loadSavedProfile();

      function loadSavedProfile() {
        try {
          const raw = localStorage.getItem(USER_PROFILE_KEY);
          return raw ? JSON.parse(raw) : null;
        } catch (_) {
          return null;
        }
      }

      function saveUserProfile(profile) {
        currentUser = profile;
        try {
          if (profile) {
            localStorage.setItem(USER_PROFILE_KEY, JSON.stringify(profile));
          } else {
            localStorage.removeItem(USER_PROFILE_KEY);
          }
        } catch (err) {
          console.warn("Não foi possível salvar o perfil Google localmente:", err);
        }
      }

      function loadSavedGoogleSession() {
        try {
          const raw = localStorage.getItem(GOOGLE_SESSION_KEY);
          if (!raw) return null;
          const session = JSON.parse(raw);
          const token = session && typeof session.accessToken === "string" ? session.accessToken : "";
          const expiresAt = Number(session && session.expiresAt);
          const activeClientId = getActiveClientId();
          if (
            !token ||
            !Number.isFinite(expiresAt) ||
            expiresAt <= Date.now() + TOKEN_EXPIRY_MARGIN_MS ||
            session.clientId !== activeClientId
          ) {
            localStorage.removeItem(GOOGLE_SESSION_KEY);
            return null;
          }
          return { accessToken: token, expiresAt: expiresAt, clientId: session.clientId };
        } catch (_) {
          try { localStorage.removeItem(GOOGLE_SESSION_KEY); } catch (__) {}
          return null;
        }
      }

      function persistGoogleSession(clientId) {
        try {
          localStorage.setItem(GOOGLE_SESSION_KEY, JSON.stringify({
            accessToken: accessToken,
            expiresAt: accessTokenExpiresAt,
            clientId: clientId
          }));
        } catch (err) {
          console.warn("Não foi possível persistir a sessão Google localmente:", err);
        }
      }

      function clearGoogleSession() {
        try { localStorage.removeItem(GOOGLE_SESSION_KEY); } catch (_) {}
      }

      function hasValidAccessToken() {
        return Boolean(accessToken && accessTokenExpiresAt > Date.now() + TOKEN_EXPIRY_MARGIN_MS);
      }

      function invalidateAccessToken() {
        accessToken = null;
        accessTokenExpiresAt = 0;
        driveFileId = null;
        clearGoogleSession();
      }

      function getActiveClientId() {
        let saved = "";
        try { saved = (localStorage.getItem(DRIVE_CLIENT_ID_KEY) || "").trim(); } catch (_) {}
        if (!saved) {
          try {
            const legacy = JSON.parse(localStorage.getItem(LEGACY_CLOUD_CFG_KEY) || "{}");
            saved = (legacy.googleClientId || "").trim();
          } catch (_) {}
        }
        // Quem usou a versão anterior deve passar automaticamente para a
        // credencial dedicada do Retrospectiva, sem perder Client IDs customizados.
        if (saved === PREVIOUS_SHARED_GOOGLE_CLIENT_ID) {
          saved = DEFAULT_GOOGLE_CLIENT_ID.trim();
          try { localStorage.setItem(DRIVE_CLIENT_ID_KEY, saved); } catch (_) {}
        }
        if (saved) return saved;
        if (DEFAULT_GOOGLE_CLIENT_ID && !DEFAULT_GOOGLE_CLIENT_ID.startsWith("COLE_SEU_")) {
          return DEFAULT_GOOGLE_CLIENT_ID.trim();
        }
        return "";
      }

      function formatTimeNow() {
        return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      }

      function updateGoogleAuthUI(state, statusText) {
        const loginBtn = document.getElementById("btn-google-login");
        const loginLabel = document.getElementById("btn-google-login-label");
        const userChip = document.getElementById("google-user-chip");
        const avatarEl = document.getElementById("google-user-avatar");
        const nameEl = document.getElementById("google-user-name");
        const syncStatusEl = document.getElementById("google-sync-status");
        const localStatusEl = document.getElementById("google-local-status");
        const disconnectBtn = document.getElementById("btn-drive-disconnect");

        if (!loginBtn || !userChip) return;

        if (currentUser && (state === "connected" || state === "expired" || state === "syncing")) {
          loginBtn.style.display = "none";
          userChip.classList.add("active");
          if (disconnectBtn) disconnectBtn.style.display = "inline-flex";
          if (localStatusEl) localStatusEl.style.display = "none";

          if (avatarEl) {
            avatarEl.src = currentUser.picture || "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%232f6b55'%3E%3Ccircle cx='12' cy='8' r='4'/%3E%3Cpath d='M4 20c0-4 4-6 8-6s8 2 8 6'/%3E%3C/svg%3E";
          }
          if (nameEl) {
            nameEl.textContent = currentUser.given_name || currentUser.name || currentUser.email || "Conta Google";
            nameEl.title = currentUser.email || currentUser.name || "";
          }
          if (syncStatusEl) {
            syncStatusEl.classList.remove("ok", "syncing", "warn");
            if (state === "connected") syncStatusEl.classList.add("ok");
            if (state === "syncing") syncStatusEl.classList.add("syncing");
            if (state === "expired") syncStatusEl.classList.add("warn");
            if (statusText) {
              syncStatusEl.textContent = statusText;
              syncStatusEl.title = statusText;
            }
          }
        } else {
          loginBtn.style.display = "inline-flex";
          userChip.classList.remove("active");
          if (disconnectBtn) disconnectBtn.style.display = "none";
          if (localStatusEl) {
            localStatusEl.style.display = "inline";
            localStatusEl.textContent = statusText || "Local (Navegador)";
          }
          if (loginLabel) {
            loginLabel.textContent = state === "iframe" ? "Abrir GitHub p/ Login" : "Entrar com Google";
          }
        }
      }

      function buildFullStatePayload() {
        return Object.assign({}, appState, {
          app: "NexusRetrospectiva",
          version: 2,
          updatedAt: appState.updatedAt,
          userEmail: currentUser ? currentUser.email : null
        });
      }

      function applyFullStatePayload(payload) {
        if (!payload || typeof payload !== "object") return;
        appState = normalizeState(payload);
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(appState));
        } catch (err) {
          console.warn("Não foi possível salvar o estado restaurado da nuvem:", err);
        }
        if (typeof renderAll === "function") renderAll();
      }

      function comparableState(state) {
        const normalized = normalizeState(state);
        return JSON.stringify({ activeYear: normalized.activeYear, years: normalized.years });
      }

      async function fetchGoogleUserProfile() {
        try {
          const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
            headers: { Authorization: `Bearer ${accessToken}` }
          });
          if (!res.ok) return;
          const info = await res.json();
          if (info && (info.email || info.name)) {
            saveUserProfile({
              name: info.name || "",
              given_name: info.given_name || "",
              email: info.email || "",
              picture: info.picture || ""
            });
          }
        } catch (err) {
          console.warn("Não foi possível obter perfil Google:", err);
        }
      }

      async function driveApiFetch(url, options = {}) {
        const headers = new Headers(options.headers || {});
        headers.set("Authorization", `Bearer ${accessToken}`);
        const res = await fetch(url, { ...options, headers });
        if (res.status === 401) {
          invalidateAccessToken();
          updateGoogleAuthUI("expired", "⚠️ Sessão expirada (clique 🔄)");
          throw new Error("Sessão Google expirada. Clique em 🔄 para reconectar.");
        }
        if (!res.ok) {
          const errText = await res.text();
          throw new Error(`Google Drive API (${res.status}): ${errText}`);
        }
        return res;
      }

      async function findCloudStateFile() {
        const q = encodeURIComponent(`name='${DRIVE_STATE_FILENAME}' and trashed=false`);
        const url = `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,name,modifiedTime)&pageSize=1`;
        const res = await driveApiFetch(url);
        const data = await res.json();
        return (data.files && data.files.length > 0) ? data.files[0] : null;
      }

      async function downloadCloudStateFile(fileId) {
        const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
        const res = await driveApiFetch(url);
        return await res.json();
      }

      async function createCloudStateFile(payload) {
        const metadata = {
          name: DRIVE_STATE_FILENAME,
          parents: ["appDataFolder"],
          mimeType: "application/json"
        };
        const boundary = "-------nexus_retrospectiva_boundary_" + Date.now();
        const body =
          `--${boundary}\r\n` +
          `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
          `${JSON.stringify(metadata)}\r\n` +
          `--${boundary}\r\n` +
          `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
          `${JSON.stringify(payload)}\r\n` +
          `--${boundary}--`;

        const res = await driveApiFetch(
          "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime",
          {
            method: "POST",
            headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
            body
          }
        );
        const created = await res.json();
        driveFileId = created.id;
        return created;
      }

      async function updateCloudStateFile(fileId, payload) {
        const url = `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,modifiedTime`;
        const res = await driveApiFetch(url, {
          method: "PATCH",
          headers: { "Content-Type": "application/json; charset=UTF-8" },
          body: JSON.stringify(payload)
        });
        return await res.json();
      }

      async function onGoogleAuthenticated(silentMode) {
        if (isSyncing) return;
        isSyncing = true;
        try {
          await fetchGoogleUserProfile();
          updateGoogleAuthUI("syncing", "⏳ Sincronizando...");

          const existing = await findCloudStateFile();
          const localPayload = buildFullStatePayload();
          const localComparable = comparableState(localPayload);
          const localItemCount = countStateItems(localPayload);
          let hasLocalSavedState = false;
          try { hasLocalSavedState = Boolean(localStorage.getItem(STORAGE_KEY)); } catch (_) {}

          if (!existing) {
            await createCloudStateFile(localPayload);
            updateGoogleAuthUI("connected", `☁️ Salvo • ${formatTimeNow()}`);
            if (!silentMode) showToast(`✅ Bem-vindo, ${currentUser && (currentUser.given_name || currentUser.name) || "usuário"}! Retrospectiva salva na nuvem.`);
          } else {
            driveFileId = existing.id;
            const cloudPayload = await downloadCloudStateFile(driveFileId);
            const cloudComparable = comparableState(cloudPayload);
            const cloudItemCount = countStateItems(cloudPayload);
            const sameData = localComparable === cloudComparable;

            if ((!hasLocalSavedState || localItemCount === 0) && cloudItemCount > 0) {
              applyFullStatePayload(cloudPayload);
              updateGoogleAuthUI("connected", `☁️ Restaurado (${cloudItemCount})`);
              showToast(`☁️ Retrospectiva restaurada da conta Google (${cloudItemCount} registros)!`);
            } else if (sameData) {
              updateGoogleAuthUI("connected", `☁️ Sincronizado • ${formatTimeNow()}`);
              if (!silentMode) showToast("☁️ Retrospectiva sincronizada!");
            } else if (silentMode && (Date.parse(cloudPayload.updatedAt) || 0) > (Date.parse(localPayload.updatedAt) || 0)) {
              applyFullStatePayload(cloudPayload);
              updateGoogleAuthUI("connected", `☁️ Atualizado da nuvem • ${formatTimeNow()}`);
            } else if (
              !silentMode &&
              localItemCount > 0 &&
              cloudItemCount > 0
            ) {
              const cloudDate = cloudPayload.updatedAt
                ? new Date(cloudPayload.updatedAt).toLocaleString("pt-BR")
                : "data desconhecida";
              const useCloud = confirm(
                `Encontramos uma retrospectiva salva na sua conta Google (${cloudItemCount} registros em ${cloudDate}).\n\n` +
                `• Clique em OK para CARREGAR a retrospectiva da nuvem (recomendado).\n` +
                `• Clique em Cancelar para SOBRESCREVER a nuvem com os dados locais atuais (${localItemCount} registros).`
              );
              if (useCloud) {
                applyFullStatePayload(cloudPayload);
                updateGoogleAuthUI("connected", `☁️ Sincronizado • ${formatTimeNow()}`);
                showToast("☁️ Retrospectiva da nuvem carregada!");
              } else {
                await updateCloudStateFile(driveFileId, localPayload);
                updateGoogleAuthUI("connected", `☁️ Nuvem atualizada • ${formatTimeNow()}`);
                showToast("☁️ Dados locais enviados para a nuvem!");
              }
            } else {
              await updateCloudStateFile(driveFileId, localPayload);
              updateGoogleAuthUI("connected", `☁️ Sincronizado • ${formatTimeNow()}`);
              if (!silentMode) showToast("☁️ Conta Google sincronizada!");
            }
          }
        } catch (err) {
          console.error("Erro na sincronização Google:", err);
          updateGoogleAuthUI("expired", "❌ Erro ao sincronizar");
          if (!silentMode) showToast(`❌ ${err.message}`);
        } finally {
          isSyncing = false;
        }
      }

      async function pushStateToDriveNow() {
        if (!hasValidAccessToken()) return false;
        if (isSyncing) { window.scheduleDriveCloudSync(); return false; }
        isSyncing = true;
        updateGoogleAuthUI("syncing", "⏳ Salvando...");
        try {
          const payload = buildFullStatePayload();
          if (!driveFileId) {
            const existing = await findCloudStateFile();
            if (existing) driveFileId = existing.id;
          }
          if (driveFileId) {
            await updateCloudStateFile(driveFileId, payload);
          } else {
            await createCloudStateFile(payload);
          }
          updateGoogleAuthUI("connected", `☁️ Salvo • ${formatTimeNow()}`);
          return true;
        } catch (err) {
          console.error("Erro ao salvar no Google Drive:", err);
          if (hasValidAccessToken()) updateGoogleAuthUI("expired", "❌ Erro ao salvar");
          return false;
        } finally {
          isSyncing = false;
        }
      }

      // Mantém compatibilidade com os gatilhos existentes de edição e importação.
      window.scheduleDriveCloudSync = function () {
        if (!hasValidAccessToken()) {
          if (accessToken) {
            invalidateAccessToken();
            if (currentUser) updateGoogleAuthUI("expired", "⚠️ Sessão expirada (clique 🔄)");
          }
          return;
        }
        clearTimeout(syncDebounceTimer);
        updateGoogleAuthUI("syncing", "⏳ Salvando...");
        syncDebounceTimer = setTimeout(() => {
          pushStateToDriveNow();
        }, 800);
      };

      async function ensureTokenClient(clientId, silentMode) {
        if (!window.google || !google.accounts || !google.accounts.oauth2) {
          try {
            if (!gsiScriptPromise) {
              gsiScriptPromise = loadScript(GSI_SCRIPT_URL).catch((err) => {
                gsiScriptPromise = null;
                throw err;
              });
            }
            await gsiScriptPromise;
          } catch (err) {
            console.error("Falha ao carregar Google Identity Services:", err);
            if (!silentMode) showToast("❌ Não foi possível carregar a biblioteca do Google. Verifique sua conexão.", 4000);
            return false;
          }
        }
        if (!window.google || !google.accounts || !google.accounts.oauth2) {
          if (!silentMode) showToast("⏳ Biblioteca do Google ainda carregando, tente em 2 segundos...");
          return false;
        }
        tokenClient = google.accounts.oauth2.initTokenClient({
          client_id: clientId,
          scope: GOOGLE_SCOPES,
          callback: async (tokenResponse) => {
            if (tokenResponse && tokenResponse.error) {
              if (!silentMode) {
                console.error("OAuth error:", tokenResponse);
                showToast(`❌ Falha no login Google: ${tokenResponse.error}`);
              }
              if (currentUser) {
                updateGoogleAuthUI("expired", "⚠️ Clique 🔄 para reconectar");
              }
              return;
            }
            if (!tokenResponse || !tokenResponse.access_token) {
              if (currentUser) updateGoogleAuthUI("expired", "⚠️ Clique 🔄 para reconectar");
              return;
            }
            accessToken = tokenResponse.access_token;
            accessTokenExpiresAt = Date.now() + (Math.max(60, Number(tokenResponse.expires_in) || 3600) * 1000);
            driveFileId = null;
            persistGoogleSession(clientId);
            await onGoogleAuthenticated(silentMode);
          }
        });
        return true;
      }

      window.handleGoogleAuthAction = async function () {
        if (window.self !== window.top) {
          showToast("↗️ Abrindo no GitHub Pages para autenticar com Google...");
          window.open(GITHUB_PAGES_URL, "_blank", "noopener");
          return;
        }
        if (window.location.protocol === "file:") {
          openDriveConfigModal();
          showToast("⚠️ O Google OAuth exige HTTP/HTTPS. Abra a página pelo GitHub Pages ou localhost.", 4500);
          return;
        }

        const clientId = getActiveClientId();
        if (!clientId) {
          openDriveConfigModal();
          return;
        }

        if (hasValidAccessToken()) {
          const saved = await pushStateToDriveNow();
          if (saved) showToast("☁️ Sincronizado manualmente com sua conta Google!");
          return;
        }
        if (accessToken) {
          invalidateAccessToken();
          if (currentUser) updateGoogleAuthUI("expired", "⚠️ Sessão expirada (clique 🔄)");
        }

        const ready = await ensureTokenClient(clientId, false);
        if (!ready) return;
        const reqOpts = { prompt: "" };
        if (currentUser && currentUser.email) {
          reqOpts.hint = currentUser.email;
        }
        tokenClient.requestAccessToken(reqOpts);
      };

      window.signOutGoogleAccount = function () {
        if (accessToken && window.google && google.accounts && google.accounts.oauth2) {
          google.accounts.oauth2.revoke(accessToken, () => {});
        }
        clearTimeout(syncDebounceTimer);
        invalidateAccessToken();
        tokenClient = null;
        saveUserProfile(null);
        closeDriveConfigModal();
        updateGoogleAuthUI("disconnected", "Local (Navegador)");
        showToast("🔌 Você saiu da conta Google.");
      };

      window.openDriveConfigModal = function () {
        const modal = document.getElementById("modal-drive-config");
        const input = document.getElementById("input-google-client-id");
        const originEl = document.getElementById("current-origin-display");
        if (originEl) originEl.textContent = window.location.origin;
        if (input) input.value = getActiveClientId();
        if (modal) modal.classList.add("open");
      };

      window.closeDriveConfigModal = function () {
        const modal = document.getElementById("modal-drive-config");
        if (modal) modal.classList.remove("open");
      };

      window.saveDriveClientIdAndConnect = function () {
        const input = document.getElementById("input-google-client-id");
        const val = (input ? input.value : "").trim();
        if (!val || !val.includes(".apps.googleusercontent.com")) {
          showToast("⚠️ Insira um Client ID válido (*.apps.googleusercontent.com)");
          return;
        }
        const previousClientId = getActiveClientId();
        localStorage.setItem(DRIVE_CLIENT_ID_KEY, val);
        tokenClient = null;
        if (previousClientId !== val) {
          invalidateAccessToken();
          if (currentUser) updateGoogleAuthUI("expired", "⚠️ Reconecte com o novo Client ID");
        }
        closeDriveConfigModal();
        handleGoogleAuthAction();
      };

      // Inicialização ao abrir a página: restaura a sessão persistida e sincroniza.
      const savedGoogleSession = loadSavedGoogleSession();
      if (savedGoogleSession) {
        accessToken = savedGoogleSession.accessToken;
        accessTokenExpiresAt = savedGoogleSession.expiresAt;
      }

      if (window.self !== window.top) {
        updateGoogleAuthUI("iframe", "Modo Incorporado");
      } else if (savedGoogleSession) {
        if (currentUser) updateGoogleAuthUI("syncing", "⏳ Reconectando sessão...");
        setTimeout(() => {
          if (hasValidAccessToken()) onGoogleAuthenticated(true);
        }, 0);
      } else if (currentUser) {
        updateGoogleAuthUI("expired", "⚠️ Clique 🔄 para reconectar");
        const reconnectSaved = async () => {
          const clientId = getActiveClientId();
          if (!clientId || hasValidAccessToken() || !currentUser) return;
          const ready = await ensureTokenClient(clientId, true);
          if (ready && currentUser && !hasValidAccessToken()) {
            tokenClient.requestAccessToken({ prompt: "none", hint: currentUser.email });
          }
        };
        if (document.readyState === "complete") {
          setTimeout(reconnectSaved, 0);
        } else {
          window.addEventListener("load", () => setTimeout(reconnectSaved, 0), { once: true });
        }
      }
    })();

    /* =====================================================================
       MODAIS & RENDER GERAL
       ===================================================================== */
    function openModal(id) { document.getElementById(id)?.classList.add("open"); }
    function closeModal(id) { document.getElementById(id)?.classList.remove("open"); }

    function applyTheme(t) {
      prefs.theme = t;
      document.documentElement.setAttribute("data-theme", t);
      document.getElementById("themeSelect").value = t;
      savePrefs();
    }

    function renderAll() {
      renderYearSelect();
      renderHero();
      renderGrid();
    }

    /* =====================================================================
       EVENT LISTENERS
       ===================================================================== */
    function bindEvents() {
      document.getElementById("themeSelect").addEventListener("change", (e) => applyTheme(e.target.value));
      document.getElementById("yearSelect").addEventListener("change", (e) => {
        appState.activeYear = e.target.value;
        activePolaroidIndex = 0;
        renderAll();
      });

      document.getElementById("btnStories").addEventListener("click", startStories);
      document.getElementById("btnPoster").addEventListener("click", openPosterModal);
      document.getElementById("btnCms").addEventListener("click", () => openCmsModal("profile"));
      document.getElementById("btnExportFooter").addEventListener("click", exportJson);
      document.getElementById("btnKonamiHint").addEventListener("click", triggerKonami);

      document.getElementById("btnViewGrid").addEventListener("click", () => { prefs.viewMode = "grid"; savePrefs(); renderGrid(); });
      document.getElementById("btnViewList").addEventListener("click", () => { prefs.viewMode = "list"; savePrefs(); renderGrid(); });

      document.getElementById("filterBar").addEventListener("click", (e) => {
        const btn = e.target.closest(".filter-pill");
        if (!btn) return;
        prefs.filter = btn.dataset.filter;
        savePrefs();
        renderGrid();
      });

      // Delegação nos cards Bento
      document.getElementById("bentoGrid").addEventListener("click", (e) => {
        const spoiler = e.target.closest("[data-action='toggle-spoiler']");
        if (spoiler) {
          e.stopPropagation();
          activeSpoilerRevealed = !activeSpoilerRevealed;
          spoiler.classList.toggle("revealed", activeSpoilerRevealed);
          return;
        }
        const vinylBtn = e.target.closest("[data-action='toggle-vinyl']");
        if (vinylBtn) {
          e.stopPropagation();
          const playing = SynthPlayer.toggle();
          renderGrid();
          showToast(playing ? "🎵 Tocando synthwave/lo-fi offline!" : "Player pausado.");
          return;
        }
        const pol = e.target.closest("[data-action='cycle-polaroid']");
        if (pol) {
          e.stopPropagation();
          activePolaroidIndex++;
          renderGrid();
          return;
        }
        const card = e.target.closest(".cat-card");
        if (card && card.dataset.cat) openDetailModal(card.dataset.cat);
      });

      // Fechamento de modais
      document.querySelectorAll("[data-close]").forEach((btn) => {
        btn.addEventListener("click", () => closeModal(btn.dataset.close));
      });
      document.querySelectorAll(".modal-backdrop").forEach((bd) => {
        bd.addEventListener("click", (e) => { if (e.target === bd) bd.classList.remove("open"); });
      });

      document.getElementById("detailEditShortcut").addEventListener("click", () => {
        closeModal("detailModal");
        openCmsModal(currentDetailCat || "profile");
      });

      // CMS
      document.getElementById("cmsSaveBtn").addEventListener("click", () => {
        try {
          commitActiveCmsTabToDraft();
          appState.years[appState.activeYear] = migrateYearData(cmsDraftYear, appState.activeYear);
          persistLocalState(true);
          closeModal("cmsModal");
          renderAll();
          showToast("Retrospectiva atualizada e salva!");
        } catch (e) {
          showToast(e.message, 4200);
        }
      });

      document.getElementById("cmsNewYearBtn").addEventListener("click", () => {
        const ny = prompt("Digite o novo ano (ex.: 2027):", String(Number(appState.activeYear) + 1));
        if (!ny || !/^\d{4}$/.test(ny.trim())) { if (ny) showToast("Informe um ano válido com 4 dígitos."); return; }
        const k = ny.trim();
        if (!appState.years[k]) {
          appState.years[k] = migrateYearData(JSON.parse(JSON.stringify(buildDefaultYear2026())), k);
          appState.years[k].profile.tagline = "TEMPORADA " + k;
        }
        appState.activeYear = k;
        cmsDraftYear = JSON.parse(JSON.stringify(appState.years[k]));
        document.getElementById("cmsYearLabel").textContent = k;
        persistLocalState(true);
        renderAll();
        renderCms();
        showToast(`Ano ${k} criado!`);
      });

      document.getElementById("cmsExportBtn").addEventListener("click", exportJson);
      document.getElementById("cmsImportBtn").addEventListener("click", () => document.getElementById("cmsImportFile").click());
      document.getElementById("cmsImportFile").addEventListener("change", (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const parsed = JSON.parse(String(reader.result));
            if (!parsed.years && parsed.books && Array.isArray(parsed.books.items)) {
              const targetYear = String(parsed.year || appState.activeYear || "2026");
              const baseYear = JSON.parse(JSON.stringify(getYearData()));
              appState.years[targetYear] = migrateYearData(
                Object.assign({}, baseYear, {
                  books: Object.assign({}, baseYear.books, parsed.books)
                }),
                targetYear
              );
              appState.activeYear = targetYear;
              persistLocalState(true);
              cmsDraftYear = JSON.parse(JSON.stringify(getYearData()));
              renderAll();
              renderCms();
              showToast(`Livros do Skoob (${targetYear}) importados!`);
              return;
            }
            appState = normalizeState(parsed);
            persistLocalState(true);
            cmsDraftYear = JSON.parse(JSON.stringify(getYearData()));
            renderAll();
            renderCms();
            showToast("JSON importado (migração automática para 8 categorias aplicada)!");
          } catch (err) {
            showToast("Arquivo JSON inválido.", 4000);
          }
        };
        reader.readAsText(file);
        e.target.value = "";
      });

      document.getElementById("cmsResetBtn").addEventListener("click", () => {
        if (!confirm("Restaurar os dados de exemplo originais? Isso substituirá seus dados locais atuais.")) return;
        appState = buildDefaultState();
        persistLocalState(true);
        closeModal("cmsModal");
        renderAll();
        showToast("Dados padrão restaurados.");
      });

      // Pôster
      document.getElementById("printPosterBtn").addEventListener("click", () => window.print());
      document.getElementById("copyPosterSummaryBtn").addEventListener("click", () => {
        const y = getYearData();
        const rpg = computeRpg(y);
        const txt = `🌌 NEXUS ${appState.activeYear} — ${y.profile.name} (Nível ${rpg.level} • ${rpg.archetype})\n` +
          `📚 Livros: ${y.books.count} (${fmtNum(y.books.pages)} págs)\n` +
          `🎬 Telas: ${y.movies.moviesCount} filmes, ${y.movies.seriesCount} séries\n` +
          `⚡ Animes: ${y.anime.count} (${y.anime.episodes} eps)\n` +
          `📖 Mangás/Webtoons: ${y.manga.chapters} cap\n` +
          `🖥 Steam: ${y.steam.hours}h (${y.steam.topGame})\n` +
          `🎮 Xbox: +${fmtNum(y.xbox.gamerscoreYear)}G\n` +
          `🎵 YouTube Music: ${fmtNum(y.music.minutes)}m (${y.music.topArtist} — ${y.music.topSong})\n` +
          `📸 Google Photos: ${fmtNum(y.photos.total)} fotos`;
        copyText(txt, "Resumo completo copiado!");
      });

      // Stories controls
      document.getElementById("storyCloseBtn").addEventListener("click", stopStories);
      document.getElementById("storyPauseBtn").addEventListener("click", () => {
        storyPaused = !storyPaused;
        document.getElementById("storyPauseBtn").textContent = storyPaused ? "▶" : "⏸";
      });
      document.getElementById("storyPrevZone").addEventListener("click", () => {
        if (storyIdx > 0) { storyIdx--; storyProgress = 0; renderStorySlide(); }
      });
      document.getElementById("storyNextZone").addEventListener("click", () => {
        if (storyIdx < currentSlides.length - 1) { storyIdx++; storyProgress = 0; renderStorySlide(); }
        else stopStories();
      });

      // Teclado global (Stories + Lightbox + Modais + Konami Code)
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          stopStories();
          document.querySelectorAll(".modal-backdrop.open").forEach((m) => m.classList.remove("open"));
        }
        if (document.getElementById("storiesOverlay").classList.contains("open")) {
          if (e.key === "ArrowRight" && storyIdx < currentSlides.length - 1) { storyIdx++; storyProgress = 0; renderStorySlide(); }
          if (e.key === "ArrowLeft" && storyIdx > 0) { storyIdx--; storyProgress = 0; renderStorySlide(); }
          if (e.key === " ") {
            e.preventDefault();
            storyPaused = !storyPaused;
            document.getElementById("storyPauseBtn").textContent = storyPaused ? "▶" : "⏸";
          }
          return;
        }
        const tag = (e.target && e.target.tagName) || "";
        if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
        const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
        konamiBuf.push(k);
        if (konamiBuf.length > KONAMI_SEQ.length) konamiBuf.shift();
        if (KONAMI_SEQ.every((v, i) => konamiBuf[i] === v)) {
          konamiBuf = [];
          triggerKonami();
        }
      });
    }

        /* =====================================================================
       NEXUS HIGH-RES EXPORT — PÔSTER HORIZONTAL (2400x1350)
       + STORIES VERTICAIS (1080x1920) COM NUVENS DE CAPAS
       ===================================================================== */
    const NX_COVER_PROXY = (url, w = 420, h = 600) => {
      if (!url) return "";
      const u = String(url).trim();
      if (!u) return "";
      if (u.startsWith("data:") || u.startsWith("blob:")) return u;
      if (u.startsWith("https://wsrv.nl/")) return u;
      return `https://wsrv.nl/?url=${encodeURIComponent(u)}&w=${w}&h=${h}&fit=cover&output=jpg&q=82`;
    };

    const nxResolvedImgs = new Map();
    const nxImgPromises = new Map();

    function nxLoadImage(url) {
      if (!url) return Promise.resolve(null);
      if (nxResolvedImgs.has(url)) return Promise.resolve(nxResolvedImgs.get(url));
      if (nxImgPromises.has(url)) return nxImgPromises.get(url);

      const p = new Promise((resolve) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.referrerPolicy = "no-referrer";
        let done = false;
        const finish = (val) => {
          if (done) return;
          done = true;
          if (val) nxResolvedImgs.set(url, val);
          resolve(val);
        };
        const timer = setTimeout(() => finish(null), 5000);
        img.onload = () => { clearTimeout(timer); finish(img); };
        img.onerror = () => { clearTimeout(timer); finish(null); };
        img.src = url;
      });

      nxImgPromises.set(url, p);
      return p;
    }

    async function nxPreloadCovers(covers) {
      const urls = [...new Set(
        covers.map((c) => NX_COVER_PROXY(c.url, 420, 600)).filter(Boolean)
      )];
      await Promise.all(urls.map((u) => nxLoadImage(u)));
      if (document.fonts && document.fonts.ready) {
        try { await document.fonts.ready; } catch (_) {}
      }
    }

    function nxGetThemeColors() {
      const cs = getComputedStyle(document.documentElement);
      const g = (v, fb) => (cs.getPropertyValue(v) || "").trim() || fb;
      return {
        bgBase: g("--bg-base", "#07090f"),
        bgElevated: g("--bg-elevated", "#0e1320"),
        textPrimary: g("--text-primary", "#f1f5f9"),
        textSecondary: g("--text-secondary", "#94a3b8"),
        textMuted: g("--text-muted", "#64748b"),
        accentMain: g("--accent-main", "#7c3aed"),
        accentAlt: g("--accent-alt", "#06b6d4"),
        catBooks: g("--cat-books", "#e09f3e"),
        catMovies: g("--cat-movies", "#e63946"),
        catAnime: g("--cat-anime", "#9d4edd"),
        catManga: g("--cat-manga", "#00b4d8"),
        catSteam: g("--cat-steam", "#66c0f4"),
        catXbox: g("--cat-xbox", "#22c55e"),
        catMusic: g("--cat-music", "#ff0033"),
        catPhotos: g("--cat-photos", "#34a853"),
      };
    }

    function nxHexToRgba(hex, alpha) {
      try {
        let h = String(hex || "#7c3aed").replace("#", "").trim();
        if (h.length === 3) h = h.split("").map((c) => c + c).join("");
        const n = parseInt(h, 16);
        const r = (n >> 16) & 255;
        const g = (n >> 8) & 255;
        const b = n & 255;
        return `rgba(${r},${g},${b},${alpha})`;
      } catch (_) {
        return `rgba(124,58,237,${alpha})`;
      }
    }

    function nxRoundRect(ctx, x, y, w, h, r) {
      const rr = Math.min(r, w / 2, h / 2);
      ctx.beginPath();
      ctx.moveTo(x + rr, y);
      ctx.arcTo(x + w, y, x + w, y + h, rr);
      ctx.arcTo(x + w, y + h, x, y + h, rr);
      ctx.arcTo(x, y + h, x, y, rr);
      ctx.arcTo(x, y, x + w, y, rr);
      ctx.closePath();
    }

    function nxDrawTextWrapped(ctx, text, x, y, maxWidth, lineHeight, maxLines = 2) {
      const words = String(text || "").split(/\s+/).filter(Boolean);
      let line = "";
      let lines = [];
      for (const word of words) {
        const test = line ? line + " " + word : word;
        if (ctx.measureText(test).width > maxWidth && line) {
          lines.push(line);
          line = word;
          if (lines.length === maxLines) break;
        } else {
          line = test;
        }
      }
      if (lines.length < maxLines && line) lines.push(line);
      lines.forEach((l, i) => {
        ctx.fillText(l, x, y + i * lineHeight);
      });
      return lines.length * lineHeight;
    }

    function nxCollectCovers(y) {
      const out = {
        books: [], movies: [], series: [], anime: [], manga: [],
        music: [], steam: [], xbox: [], photos: [], all: []
      };

      (y.books?.items || []).forEach((b) => {
        out.books.push({
          title: b.title || "Livro",
          subtitle: b.author || "",
          url: resolveBookCover(b),
          icon: "📚",
          color: "#e09f3e"
        });
      });

      const trakt = y.movies?.trakt || {};
      (trakt.moviesList || []).forEach((m) => {
        out.movies.push({
          title: m.title || "Filme",
          subtitle: m.year ? String(m.year) : "",
          url: traktPosterUrl(m.images) || (m.traktId ? `media.trakt.tv/movies/${m.traktId}/medium/poster.webp` : ""),
          icon: "🎬",
          color: "#e63946"
        });
      });
      (trakt.topShows || []).forEach((s) => {
        out.series.push({
          title: s.title || "Série",
          subtitle: s.year ? String(s.year) : "",
          url: traktPosterUrl(s.images) || (s.traktId ? `media.trakt.tv/shows/${s.traktId}/medium/poster.webp` : ""),
          icon: "📺",
          color: "#e63946"
        });
      });
      (y.movies?.items || []).forEach((it) => {
        const url = traktPosterUrl(it.images);
        if (it.type === "Filme") out.movies.push({ title: it.title, subtitle: "", url, icon: "🎬", color: "#e63946" });
        else out.series.push({ title: it.title, subtitle: "", url, icon: "📺", color: "#e63946" });
      });

      (y.anime?.items || []).forEach((a) => {
        out.anime.push({
          title: a.title || "Anime",
          subtitle: a.studio || "",
          url: a.cover || a.poster || a.image || "",
          icon: "⚡",
          color: "#9d4edd"
        });
      });

      (y.manga?.items || []).forEach((m) => {
        out.manga.push({
          title: m.title || "Mangá",
          subtitle: m.format || "",
          url: m.cover || m.poster || m.image || "",
          icon: "📖",
          color: "#00b4d8"
        });
      });

      (y.music?.topArtists || []).forEach((a) => {
        out.music.push({
          title: a.name || "Artista",
          subtitle: a.plays ? `${a.plays} plays` : "",
          url: a.cover || "",
          icon: "🎤",
          color: "#ff0033"
        });
      });
      (y.music?.topSongs || []).forEach((s) => {
        out.music.push({
          title: s.title || "Música",
          subtitle: s.artist || "",
          url: s.cover || "",
          icon: "🎵",
          color: "#ff0033"
        });
      });

      (y.steam?.items || []).forEach((g) => {
        const url = g.appid ? steamCoverUrl(g.appid) : "";
        out.steam.push({
          title: g.title || "Jogo Steam",
          subtitle: g.hours ? `${g.hours}h` : "",
          url,
          icon: "🖥",
          color: "#66c0f4"
        });
      });

      (y.xbox?.items || []).forEach((g) => {
        out.xbox.push({
          title: g.title || "Jogo Xbox",
          subtitle: g.gs ? `${fmtNum(g.gs)} GS` : "",
          url: g.cover || "",
          icon: "🎮",
          color: "#22c55e"
        });
      });

      (y.photos?.items || []).forEach((p) => {
        out.photos.push({
          title: p.title || "Memória",
          subtitle: p.location || "",
          url: safeUrl(p.url),
          icon: "📸",
          color: "#34a853"
        });
      });

      const buckets = [
        out.books, out.series, out.movies, out.anime,
        out.manga, out.music, out.steam, out.xbox, out.photos
      ];
      const maxLen = Math.max(...buckets.map((b) => b.length), 0);
      for (let i = 0; i < maxLen; i++) {
        buckets.forEach((b) => {
          if (b[i]) out.all.push(b[i]);
        });
      }

      return out;
    }

    function nxDrawProceduralCover(ctx, cover, x, y, w, h, radius = 10) {
      const base = cover.color || "#7c3aed";
      nxRoundRect(ctx, x, y, w, h, radius);
      ctx.save();
      ctx.clip();

      const g = ctx.createLinearGradient(x, y, x + w, y + h);
      g.addColorStop(0, base);
      g.addColorStop(1, "#0b1220");
      ctx.fillStyle = g;
      ctx.fillRect(x, y, w, h);

      ctx.fillStyle = "rgba(255,255,255,0.12)";
      ctx.beginPath();
      ctx.arc(x + w * 0.82, y + h * 0.18, w * 0.32, 0, Math.PI * 2);
      ctx.fill();

      ctx.beginPath();
      ctx.arc(x + w * 0.18, y + h * 0.84, w * 0.36, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(0,0,0,0.22)";
      ctx.fill();

      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `${Math.round(h * 0.24)}px sans-serif`;
      ctx.fillText(cover.icon || "🎮", x + w / 2, y + h * 0.36);

      ctx.fillStyle = "#ffffff";
      ctx.font = `700 ${Math.max(8, Math.round(w * 0.135))}px "Space Grotesk", sans-serif`;
      nxDrawTextWrapped(ctx, cover.title || "", x + w / 2, y + h * 0.64, w * 0.84, Math.round(w * 0.16), 2);

      if (cover.subtitle) {
        ctx.fillStyle = "rgba(255,255,255,0.78)";
        ctx.font = `500 ${Math.max(7, Math.round(w * 0.10))}px "JetBrains Mono", monospace`;
        ctx.fillText(String(cover.subtitle).slice(0, 16), x + w / 2, y + h * 0.84);
      }

      ctx.restore();
    }

    function nxDrawCoverCard(ctx, cover, x, y, w, h, opts = {}) {
      const radius = opts.radius ?? 10;
      const rot = opts.rotation ?? 0;
      ctx.save();
      ctx.translate(x + w / 2, y + h / 2);
      ctx.rotate((rot * Math.PI) / 180);

      ctx.shadowColor = "rgba(0,0,0,0.55)";
      ctx.shadowBlur = 16;
      ctx.shadowOffsetY = 6;

      const proxied = NX_COVER_PROXY(cover.url, 420, 600);
      const img = proxied ? nxResolvedImgs.get(proxied) : null;

      if (img && img.width && img.height) {
        nxRoundRect(ctx, -w / 2, -h / 2, w, h, radius);
        ctx.save();
        ctx.clip();
        const srcRatio = img.width / img.height;
        const dstRatio = w / h;
        let sx = 0, sy = 0, sw = img.width, sh = img.height;
        if (srcRatio > dstRatio) {
          sw = img.height * dstRatio;
          sx = (img.width - sw) / 2;
        } else {
          sh = img.width / dstRatio;
          sy = (img.height - sh) / 2;
        }
        ctx.drawImage(img, sx, sy, sw, sh, -w / 2, -h / 2, w, h);
        ctx.restore();

        ctx.shadowColor = "transparent";
        nxRoundRect(ctx, -w / 2, -h / 2, w, h, radius);
        ctx.strokeStyle = "rgba(255,255,255,0.22)";
        ctx.lineWidth = Math.max(1, w * 0.018);
        ctx.stroke();
      } else {
        ctx.shadowColor = "transparent";
        nxDrawProceduralCover(ctx, cover, -w / 2, -h / 2, w, h, radius);
      }
      ctx.restore();
    }

    function nxDrawCoverCloud(ctx, covers, box, opts = {}) {
      if (!covers || !covers.length) return;
      const maxCards = opts.maxCards || 15;
      const list = covers.slice(0, maxCards);
      const n = list.length;
      const cols = opts.cols || Math.min(6, Math.max(3, Math.ceil(Math.sqrt(n * 1.25))));
      const rows = Math.ceil(n / cols);

      const cardRatio = 0.68;
      const overlapX = 0.12;
      const overlapY = 0.16;

      let cardW = (box.w / cols) * (1 + overlapX);
      let cardH = cardW / cardRatio;
      const maxH = (box.h / rows) * (1 + overlapY);
      if (cardH > maxH) {
        cardH = maxH;
        cardW = cardH * cardRatio;
      }

      const stepX = cardW * (1 - overlapX);
      const stepY = cardH * (1 - overlapY);

      const totalW = stepX * (cols - 1) + cardW;
      const totalH = stepY * (rows - 1) + cardH;
      const startX = box.x + (box.w - totalW) / 2;
      const startY = box.y + (box.h - totalH) / 2;

      [...Array(n).keys()].forEach((i) => {
        const row = Math.floor(i / cols);
        const col = i % cols;
        const stagger = (row % 2) * (stepX * 0.18);
        const cardX = startX + col * stepX + stagger;
        const cardY = startY + row * stepY + Math.sin(col * 1.4 + row) * 5;
        const rotation = (col - (cols - 1) / 2) * 1.8 + (row % 2 ? -1.5 : 1.5);
        nxDrawCoverCard(ctx, list[i], cardX, cardY, cardW, cardH, {
          rotation,
          radius: Math.max(6, cardW * 0.085)
        });
      });
    }

    function nxDrawRadarCanvas(ctx, scores, cx, cy, radius, colors) {
      const n = scores.length || 8;
      const angle = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / n;

      [0.25, 0.5, 0.75, 1].forEach((r) => {
        ctx.beginPath();
        scores.forEach((_, i) => {
          const a = angle(i);
          const px = cx + Math.cos(a) * radius * r;
          const py = cy + Math.sin(a) * radius * r;
          i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
        });
        ctx.closePath();
        ctx.strokeStyle = "rgba(255,255,255,0.14)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      });

      scores.forEach((_, i) => {
        const a = angle(i);
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
        ctx.strokeStyle = "rgba(255,255,255,0.12)";
        ctx.lineWidth = 1;
        ctx.stroke();
      });

      const pts = scores.map((s, i) => {
        const a = angle(i);
        const r = (clamp(num(s.val), 0, 100) / 100) * radius;
        return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r };
      });

      ctx.beginPath();
      pts.forEach((p, i) => i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
      ctx.closePath();
      ctx.fillStyle = nxHexToRgba(colors.accentMain, 0.32);
      ctx.fill();
      ctx.strokeStyle = colors.accentAlt;
      ctx.lineWidth = 3;
      ctx.stroke();

      pts.forEach((p, i) => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = colors.accentAlt;
        ctx.fill();

        const a = angle(i);
        const lx = cx + Math.cos(a) * (radius + 22);
        const ly = cy + Math.sin(a) * (radius + 22);
        ctx.fillStyle = colors.textSecondary;
        ctx.font = `600 15px "JetBrains Mono", monospace`;
        ctx.textAlign = Math.cos(a) < -0.2 ? "right" : (Math.cos(a) > 0.2 ? "left" : "center");
        ctx.textBaseline = "middle";
        ctx.fillText(scores[i].label, lx, ly);
      });
    }

    function nxPaintBackground(ctx, W, H, colors, badgeText = "NEXUS RETROSPECTIVA") {
      const bg = ctx.createLinearGradient(0, 0, W, H);
      bg.addColorStop(0, colors.bgBase);
      bg.addColorStop(1, colors.bgElevated);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);

      const glow1 = ctx.createRadialGradient(W * 0.16, H * 0.18, 10, W * 0.16, H * 0.18, W * 0.48);
      glow1.addColorStop(0, nxHexToRgba(colors.accentMain, 0.26));
      glow1.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = glow1;
      ctx.fillRect(0, 0, W, H);

      const glow2 = ctx.createRadialGradient(W * 0.86, H * 0.22, 10, W * 0.86, H * 0.22, W * 0.42);
      glow2.addColorStop(0, nxHexToRgba(colors.accentAlt, 0.20));
      glow2.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = glow2;
      ctx.fillRect(0, 0, W, H);

      ctx.strokeStyle = "rgba(255,255,255,0.035)";
      ctx.lineWidth = 1;
      const step = Math.round(W / 48);
      for (let x = 0; x < W; x += step) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
      }
      for (let y = 0; y < H; y += step) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
      }

      ctx.fillStyle = "rgba(255,255,255,0.35)";
      ctx.font = `600 ${Math.round(W * 0.011)}px "JetBrains Mono", monospace`;
      ctx.textAlign = "right";
      ctx.fillText(badgeText, W - 48, H - 28);
    }

    function nxDrawStatTile(ctx, x, y, w, h, label, value, sub, accent, colors) {
      nxRoundRect(ctx, x, y, w, h, 16);
      ctx.fillStyle = "rgba(255,255,255,0.045)";
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = accent;
      nxRoundRect(ctx, x + 16, y + 14, 38, 4, 2);
      ctx.fill();

      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillStyle = colors.textMuted;
      ctx.font = `600 ${Math.round(h * 0.14)}px "JetBrains Mono", monospace`;
      ctx.fillText(String(label).toUpperCase(), x + 18, y + 42);

      ctx.fillStyle = colors.textPrimary;
      ctx.font = `700 ${Math.round(h * 0.30)}px "Space Grotesk", sans-serif`;
      ctx.fillText(String(value), x + 18, y + h * 0.62);

      if (sub) {
        ctx.fillStyle = colors.textSecondary;
        ctx.font = `500 ${Math.round(h * 0.13)}px "Inter", sans-serif`;
        ctx.fillText(String(sub), x + 18, y + h - 16);
      }
    }

    async function nxRenderPosterCanvas(canvas) {
      const W = 2400, H = 1350;
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext("2d");
      const y = getYearData();
      const rpg = computeRpg(y);
      const colors = nxGetThemeColors();
      const covers = nxCollectCovers(y);

      await nxPreloadCovers(covers.all.slice(0, 28));

      nxPaintBackground(ctx, W, H, colors, `NEXUS ${appState.activeYear} // RETROSPECTIVA GEEK`);

      const PAD = 64;

      ctx.textAlign = "left";
      ctx.fillStyle = colors.textSecondary;
      ctx.font = `600 20px "JetBrains Mono", monospace`;
      ctx.fillText(`// RETROSPECTIVA GEEK • TEMPORADA ${appState.activeYear}`, PAD, 72);

      ctx.fillStyle = colors.textPrimary;
      ctx.font = `700 58px "Space Grotesk", sans-serif`;
      ctx.fillText(`Arquivo Geek de ${y.profile?.name || "Explorador"}`, PAD, 138);

      ctx.font = `600 22px "JetBrains Mono", monospace`;
      const lvlTxt = `NÍVEL ${rpg.level} • ${fmtNum(rpg.xp)} XP • ${rpg.archetype.toUpperCase()}`;
      const pillW = ctx.measureText(lvlTxt).width + 36;
      nxRoundRect(ctx, PAD, 162, pillW, 40, 20);
      ctx.fillStyle = nxHexToRgba(colors.accentMain, 0.28);
      ctx.fill();
      ctx.strokeStyle = nxHexToRgba(colors.accentAlt, 0.55);
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = "#fff";
      ctx.fillText(lvlTxt, PAD + 18, 189);

      nxDrawRadarCanvas(ctx, rpg.scores, 2080, 230, 150, colors);

      const kpiY = 246;
      const kpiH = 122;
      const kpiW = 348;
      const kpis = [
        { label: "Horas em telas & PC", value: fmtNum(num(y.steam?.hours) + num(y.movies?.hoursWatched)), sub: `${fmtNum(y.steam?.hours || 0)}h Steam • ${fmtNum(y.movies?.hoursWatched || 0)}h Trakt`, accent: colors.catSteam },
        { label: "Livros & Páginas", value: `${fmtNum(y.books?.count || 0)} livros`, sub: `${fmtNum(y.books?.pages || 0)} páginas lidas`, accent: colors.catBooks },
        { label: "Mídia (Trakt)", value: `${fmtNum(y.movies?.trakt?.totalEpisodes || 0)} eps`, sub: `${fmtNum(y.movies?.trakt?.totalMovies || 0)} filmes • ${fmtNum(y.movies?.seriesCount || 0)} séries`, accent: colors.catMovies },
        { label: "Música", value: `${fmtNum(Math.round((y.music?.minutes || 0) / 60))}h`, sub: `${fmtNum(y.music?.ytmPlays || y.music?.songsCount || 0)} plays`, accent: colors.catMusic },
        { label: "Xbox", value: `+${fmtNum(y.xbox?.gamerscoreYear || 0)} GS`, sub: `${fmtNum(y.xbox?.achievements || 0)} conquistas`, accent: colors.catXbox }
      ];
      kpis.forEach((k, i) => {
        nxDrawStatTile(ctx, PAD + i * (kpiW + 18), kpiY, kpiW, kpiH, k.label, k.value, k.sub, k.accent, colors);
      });

      const mainY = 398;
      const mainH = H - mainY - 64;

      const cloudW = 1520;
      nxRoundRect(ctx, PAD, mainY, cloudW, mainH, 24);
      ctx.fillStyle = "rgba(0,0,0,0.22)";
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.10)";
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = colors.accentAlt;
      ctx.font = `700 24px "JetBrains Mono", monospace`;
      ctx.textAlign = "left";
      ctx.fillText("NUVEM DE CAPAS 2026", PAD + 28, mainY + 42);

      ctx.fillStyle = colors.textMuted;
      ctx.font = `500 18px "Inter", sans-serif`;
      ctx.fillText("Livros • Filmes & Séries • Animes • Mangás • Música • Steam • Xbox • Fotos", PAD + 28, mainY + 72);

      nxDrawCoverCloud(ctx, covers.all, {
        x: PAD + 30,
        y: mainY + 96,
        w: cloudW - 60,
        h: mainH - 124
      }, { maxCards: 24, cols: 8 });

      const rightX = PAD + cloudW + 26;
      const rightW = W - rightX - PAD;
      const cellGap = 16;
      const cellW = (rightW - cellGap) / 2;
      const cellH = (mainH - cellGap * 2) / 3;

      const blocks = [
        { title: "📚 Livros", list: covers.books, sub: `${fmtNum(y.books?.count || 0)} livros`, color: colors.catBooks },
        { title: "🎬 Filmes & Séries", list: [...covers.movies, ...covers.series], sub: `${fmtNum(y.movies?.moviesCount || 0)} filmes • ${fmtNum(y.movies?.seriesCount || 0)} séries`, color: colors.catMovies },
        { title: "⚡ Animes & Mangás", list: [...covers.anime, ...covers.manga], sub: `${fmtNum(y.anime?.count || 0)} animes • ${fmtNum(y.manga?.count || 0)} mangás`, color: colors.catAnime },
        { title: "🖥 Steam & 🎮 Xbox", list: [...covers.steam, ...covers.xbox], sub: `${fmtNum(y.steam?.gamesPlayed || 0)} jogos Steam • ${fmtNum(y.xbox?.gamesPlayed || 0)} Xbox`, color: colors.catSteam },
        { title: "🎵 Música", list: covers.music, sub: `${esc(y.music?.topArtist || "—")}`, color: colors.catMusic },
        { title: "📸 Memórias", list: covers.photos, sub: `${fmtNum(y.photos?.total || 0)} fotos`, color: colors.catPhotos }
      ];

      blocks.forEach((b, idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        const bx = rightX + col * (cellW + cellGap);
        const by = mainY + row * (cellH + cellGap);

        nxRoundRect(ctx, bx, by, cellW, cellH, 16);
        ctx.fillStyle = "rgba(0,0,0,0.24)";
        ctx.fill();
        ctx.strokeStyle = "rgba(255,255,255,0.10)";
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.fillStyle = b.color;
        ctx.font = `700 17px "JetBrains Mono", monospace`;
        ctx.textAlign = "left";
        ctx.fillText(b.title.toUpperCase(), bx + 16, by + 30);

        ctx.fillStyle = colors.textSecondary;
        ctx.font = `500 13px "Inter", sans-serif`;
        ctx.fillText(b.sub, bx + 16, by + 50);

        nxDrawCoverCloud(ctx, b.list, {
          x: bx + 12,
          y: by + 60,
          w: cellW - 24,
          h: cellH - 70
        }, { maxCards: 6, cols: 3 });
      });
    }

    function nxGetStorySlides(y) {
      const rpg = computeRpg(y);
      const covers = nxCollectCovers(y);
      return [
        { id: "profile", badge: "PERFIL RPG", title: `Arquivo Geek de ${y.profile?.name || "Explorador"}`, subtitle: `Nível ${rpg.level} • ${fmtNum(rpg.xp)} XP • ${rpg.archetype}`, type: "profile", rpg, covers },
        { id: "all-cloud", badge: "NUVEM DE CAPAS", title: "Universo Visual 2026", subtitle: "Livros, Filmes, Séries, Animes, Mangás, Música, Games e Memórias", type: "all-cloud", covers },
        { id: "books-manga", badge: "LEITURA", title: "Livros & Mangás", subtitle: `${fmtNum(y.books?.count || 0)} livros • ${fmtNum(y.books?.pages || 0)} págs • ${fmtNum(y.manga?.chapters || 0)} capítulos`, type: "category", primary: covers.books, secondary: covers.manga, primaryLabel: "📚 Livros", secondaryLabel: "📖 Mangás & Webtoons", color: "#e09f3e" },
        { id: "trakt", badge: "TELA QUENTE", title: "Filmes, Séries & Animes", subtitle: `${fmtNum(y.movies?.hoursWatched || 0)}h no Trakt • ${fmtNum(y.movies?.trakt?.totalEpisodes || 0)} eps • ${fmtNum(y.movies?.trakt?.totalMovies || 0)} filmes`, type: "category", primary: [...covers.movies, ...covers.series], secondary: covers.anime, primaryLabel: "🎬 Filmes & Séries", secondaryLabel: "⚡ Animes", color: "#e63946", topLabel: `Top: ${y.movies?.topTitle || "—"}` },
        { id: "games", badge: "GAMES", title: "Steam & Xbox", subtitle: `${fmtNum(y.steam?.hours || 0)}h Steam • ${fmtNum(y.xbox?.gamerscoreYear || 0)} GS no ano`, type: "category", primary: covers.steam, secondary: covers.xbox, primaryLabel: "🖥 Steam", secondaryLabel: "🎮 Xbox", color: "#66c0f4", topLabel: `Mais jogado: ${y.steam?.topGame || y.xbox?.topGame || "—"}` },
        { id: "music-photos", badge: "TRILHA & MEMÓRIAS", title: "Música & Fotos", subtitle: `${fmtNum(Math.round((y.music?.minutes || 0) / 60))}h de música • ${fmtNum(y.photos?.total || 0)} fotos`, type: "category", primary: covers.music, secondary: covers.photos, primaryLabel: "🎵 Música & Álbuns", secondaryLabel: "📸 Memórias", color: "#ff0033", topLabel: `Artista top: ${y.music?.topArtist || "—"}` },
        { id: "summary", badge: "RESUMÃO", title: "Destaques do Ano", subtitle: "Tudo o que marcou 2026 em um só lugar", type: "summary", covers, rpg }
      ];
    }

    function nxBuildStoryDom(slide, y) {
      if (!slide) return "";
      const coversHtml = (list, max = 9) => {
        const arr = (list || []).slice(0, max);
        if (!arr.length) return `<div class="help-txt">Sem itens</div>`;
        return `<div class="story-cover-cloud">${arr.map((c) => {
          const url = NX_COVER_PROXY(c.url, 180, 260);
          const tag = c.icon || "";
          if (c.url && url) {
            return `<div class="story-cover-item"><img src="${esc(url)}" alt="${esc(c.title)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentElement.classList.add('proc');this.parentElement.innerHTML='<span>${tag}</span>${esc((c.title||'').slice(0,18))}';" /><span class="sc-tag">${tag}</span></div>`;
          }
          return `<div class="story-cover-item proc" style="background:linear-gradient(135deg,${esc(c.color||'#333')},#0b1220)"><span>${tag}</span>${esc((c.title || "").slice(0, 16))}</div>`;
        }).join("")}</div>`;
      };

      if (slide.type === "profile") {
        const rpg = slide.rpg;
        return `
          <div class="mono" style="font-size:11px;color:var(--accent-alt);letter-spacing:0.08em;margin-bottom:4px;">${esc(slide.badge)}</div>
          <h2 style="margin:0;font-family:var(--font-display);font-size:24px;line-height:1.15;">${esc(slide.title)}</h2>
          <div style="font-size:12px;color:var(--text-secondary);">${esc(slide.subtitle)}</div>
          <div class="story-cover-cloud" style="margin-top:6px;gap:10px;">
            <div class="steam-detail-tile" style="min-width:110px;"><small>Nível</small><strong>${rpg.level}</strong></div>
            <div class="steam-detail-tile" style="min-width:110px;"><small>XP</small><strong>${fmtNum(rpg.xp)}</strong></div>
            <div class="steam-detail-tile" style="min-width:110px;"><small>Arquétipo</small><strong style="font-size:12px;">${esc(rpg.archetype)}</strong></div>
          </div>
          <div style="font-size:11.5px;color:var(--text-muted);margin-top:8px;">Veja no PNG exportado o radar RPG completo em alta resolução.</div>
        `;
      }

      if (slide.type === "all-cloud") {
        return `
          <div class="mono" style="font-size:11px;color:var(--accent-alt);letter-spacing:0.08em;">${esc(slide.badge)}</div>
          <h2 style="margin:0;font-family:var(--font-display);font-size:24px;">${esc(slide.title)}</h2>
          <div style="font-size:11.5px;color:var(--text-secondary);">${esc(slide.subtitle)}</div>
          ${coversHtml(slide.covers.all, 18)}
        `;
      }

      if (slide.type === "category") {
        return `
          <div class="mono" style="font-size:11px;color:var(--accent-alt);letter-spacing:0.08em;">${esc(slide.badge)}</div>
          <h2 style="margin:0;font-family:var(--font-display);font-size:24px;">${esc(slide.title)}</h2>
          <div style="font-size:11.5px;color:var(--text-secondary);">${esc(slide.subtitle)}</div>
          ${slide.topLabel ? `<div style="font-size:12px;color:var(--text-primary);font-weight:600;">${esc(slide.topLabel)}</div>` : ""}
          <div style="width:100%;text-align:left;font-size:11px;font-family:var(--font-mono);color:var(--text-muted);margin-top:6px;">${esc(slide.primaryLabel || "")}</div>
          ${coversHtml(slide.primary, 9)}
          <div style="width:100%;text-align:left;font-size:11px;font-family:var(--font-mono);color:var(--text-muted);margin-top:6px;">${esc(slide.secondaryLabel || "")}</div>
          ${coversHtml(slide.secondary, 6)}
        `;
      }

      return `
        <div class="mono" style="font-size:11px;color:var(--accent-alt);letter-spacing:0.08em;">${esc(slide.badge)}</div>
        <h2 style="margin:0;font-family:var(--font-display);font-size:24px;">${esc(slide.title)}</h2>
        ${coversHtml(slide.covers.all, 15)}
      `;
    }

    async function nxRenderStoryCanvas(slideIndex) {
      const y = getYearData();
      const colors = nxGetThemeColors();
      const slides = nxGetStorySlides(y);
      const idx = Math.max(0, Math.min(slides.length - 1, slideIndex));
      const slide = slides[idx];

      const canvas = document.createElement("canvas");
      const W = 1080, H = 1920;
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext("2d");

      const coversToPreload = [
        ...(slide.covers?.all || []),
        ...(slide.primary || []),
        ...(slide.secondary || [])
      ].slice(0, 26);
      await nxPreloadCovers(coversToPreload);

      nxPaintBackground(ctx, W, H, colors, `NEXUS ${appState.activeYear} • ${idx + 1}/${slides.length}`);

      const PAD = 56;

      ctx.textAlign = "left";
      ctx.fillStyle = colors.accentAlt;
      ctx.font = `700 22px "JetBrains Mono", monospace`;
      ctx.fillText(`// ${slide.badge}`, PAD, 100);

      ctx.fillStyle = colors.textPrimary;
      ctx.font = `700 54px "Space Grotesk", sans-serif`;
      nxDrawTextWrapped(ctx, slide.title, PAD, 170, W - PAD * 2, 60, 2);

      ctx.fillStyle = colors.textSecondary;
      ctx.font = `500 24px "Inter", sans-serif`;
      nxDrawTextWrapped(ctx, slide.subtitle, PAD, 286, W - PAD * 2, 32, 2);

      const contentY = 360;

      if (slide.type === "profile") {
        const rpg = slide.rpg;
        const tiles = [
          { label: "Nível", val: String(rpg.level), sub: `${fmtNum(rpg.xp)} XP`, c: colors.accentMain },
          { label: "Arquétipo", val: rpg.archetype, sub: "Perfil RPG 2026", c: colors.accentAlt },
          { label: "Horas totais", val: fmtNum(num(y.steam?.hours) + num(y.movies?.hoursWatched)), sub: "Steam + Trakt", c: colors.catSteam },
          { label: "Conquistas", val: fmtNum(y.steam?.achievements || 0), sub: "Steam 2026", c: colors.catXbox }
        ];
        const tw = (W - PAD * 2 - 20) / 2;
        tiles.forEach((t, i) => {
          const tx = PAD + (i % 2) * (tw + 20);
          const ty = contentY + Math.floor(i / 2) * 160;
          nxDrawStatTile(ctx, tx, ty, tw, 140, t.label, t.val, t.sub, t.c, colors);
        });

        nxDrawRadarCanvas(ctx, rpg.scores, W / 2, contentY + 520, 230, colors);

        nxDrawCoverCloud(ctx, slide.covers.all, {
          x: PAD, y: contentY + 840, w: W - PAD * 2, h: 520
        }, { maxCards: 12, cols: 5 });
      } else if (slide.type === "all-cloud") {
        nxDrawCoverCloud(ctx, slide.covers.all, {
          x: PAD, y: contentY, w: W - PAD * 2, h: 1380
        }, { maxCards: 20, cols: 5 });
      } else if (slide.type === "category") {
        ctx.fillStyle = colors.textMuted;
        ctx.font = `700 20px "JetBrains Mono", monospace`;
        ctx.fillText((slide.primaryLabel || "").toUpperCase(), PAD, contentY + 20);

        nxDrawCoverCloud(ctx, slide.primary, {
          x: PAD, y: contentY + 40, w: W - PAD * 2, h: 680
        }, { maxCards: 9, cols: 4 });

        if (slide.secondary && slide.secondary.length) {
          ctx.fillStyle = colors.textMuted;
          ctx.font = `700 20px "JetBrains Mono", monospace`;
          ctx.fillText((slide.secondaryLabel || "").toUpperCase(), PAD, contentY + 780);
          nxDrawCoverCloud(ctx, slide.secondary, {
            x: PAD, y: contentY + 800, w: W - PAD * 2, h: 560
          }, { maxCards: 6, cols: 3 });
        }

        if (slide.topLabel) {
          ctx.fillStyle = colors.textPrimary;
          ctx.font = `700 24px "Space Grotesk", sans-serif`;
          ctx.fillText(slide.topLabel, PAD, H - 110);
        }
      } else {
        nxDrawCoverCloud(ctx, slide.covers.all, {
          x: PAD, y: contentY, w: W - PAD * 2, h: 720
        }, { maxCards: 15, cols: 5 });

        const lines = [
          `📚 Top livro: ${y.books?.topTitle || "—"}`,
          `🎬 Top filme/série: ${y.movies?.topTitle || "—"}`,
          `⚡ Top anime: ${y.anime?.topTitle || "—"}`,
          `📖 Top mangá: ${y.manga?.topTitle || "—"}`,
          `🎵 Top artista: ${y.music?.topArtist || "—"}`,
          `🖥 Mais jogado: ${y.steam?.topGame || "—"}`
        ];
        ctx.font = `500 24px "Inter", sans-serif`;
        lines.forEach((l, i) => {
          ctx.fillStyle = colors.textSecondary;
          ctx.fillText(l, PAD, contentY + 780 + i * 46);
        });
      }

      return canvas;
    }

    function nxDownloadCanvas(canvas, filename) {
      return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (!blob) return reject(new Error("Falha ao gerar PNG (canvas vazio)"));
          const a = document.createElement("a");
          const url = URL.createObjectURL(blob);
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 2500);
          resolve();
        }, "image/png");
      });
    }

    let nxPosterCanvasEl = null;

    async function nxOpenPosterModal() {
      const modal = document.getElementById("posterModal");
      const sheet = document.getElementById("posterSheet");
      const yearTitle = document.getElementById("posterYearTitle");
      if (yearTitle) yearTitle.textContent = appState.activeYear;

      modal.classList.add("open");
      if (!sheet) return;

      sheet.innerHTML = `
        <div class="nx-export-loading" id="nxPosterLoading">
          <div class="nx-spinner"></div>
          <div>Gerando pôster horizontal 2400×1350 em alta resolução…</div>
          <div class="help-txt">Carregando nuvens de capas com segurança (CORS).</div>
        </div>
        <canvas id="posterHighResCanvas" class="hidden"></canvas>
      `;

      const canvas = document.getElementById("posterHighResCanvas");
      nxPosterCanvasEl = canvas;

      try {
        await nxRenderPosterCanvas(canvas);
        const loading = document.getElementById("nxPosterLoading");
        if (loading) loading.remove();
        canvas.classList.remove("hidden");
      } catch (err) {
        console.error("Erro ao gerar pôster:", err);
        const loading = document.getElementById("nxPosterLoading");
        if (loading) loading.innerHTML = `<div>Erro ao gerar pôster: ${esc(err.message)}</div>`;
      }
    }

    let nxStoryState = { index: 0, timer: null, paused: false, slides: [], progressStart: 0 };

    function nxStopStoryAutoplay() {
      if (nxStoryState.timer) {
        clearInterval(nxStoryState.timer);
        nxStoryState.timer = null;
      }
    }

    function nxRenderStoryCurrentDom() {
      const y = getYearData();
      nxStoryState.slides = nxGetStorySlides(y);
      const total = nxStoryState.slides.length;
      const idx = Math.max(0, Math.min(total - 1, nxStoryState.index));
      nxStoryState.index = idx;
      const slide = nxStoryState.slides[idx];

      const barsEl = document.getElementById("storyBars");
      if (barsEl) {
        barsEl.innerHTML = nxStoryState.slides.map((_, i) => `
          <div class="story-bar">
            <div class="story-bar-fill" id="nxStoryBarFill_${i}" style="width:${i < idx ? 100 : (i === idx ? 0 : 0)}%;"></div>
          </div>
        `).join("");
      }

      const contentEl = document.getElementById("storyContent");
      if (contentEl) contentEl.innerHTML = nxBuildStoryDom(slide, y);

      const counter = document.getElementById("storyCounter");
      if (counter) counter.textContent = `${idx + 1} / ${total}`;

      const badge = document.getElementById("storyBadge");
      if (badge) badge.textContent = `NEXUS ${appState.activeYear} // ${slide.badge}`;
    }

    function nxStartStoryAutoplay() {
      nxStopStoryAutoplay();
      const total = nxStoryState.slides.length || 1;
      const DURATION = 7000;
      nxStoryState.progressStart = Date.now();

      nxStoryState.timer = setInterval(() => {
        if (nxStoryState.paused) {
          nxStoryState.progressStart += 120;
          return;
        }
        const elapsed = Date.now() - nxStoryState.progressStart;
        const pct = Math.min(100, (elapsed / DURATION) * 100);
        const fill = document.getElementById(`nxStoryBarFill_${nxStoryState.index}`);
        if (fill) fill.style.width = pct + "%";

        if (pct >= 100) {
          if (nxStoryState.index >= total - 1) {
            nxStopStoryAutoplay();
          } else {
            nxStoryState.index++;
            nxRenderStoryCurrentDom();
            nxStoryState.progressStart = Date.now();
          }
        }
      }, 120);
    }

    function nxOpenStoriesOverlay(startIndex = 0) {
      const overlay = document.getElementById("storiesOverlay");
      overlay.classList.add("open");

      nxStoryState.index = startIndex;
      nxStoryState.paused = false;
      nxRenderStoryCurrentDom();

      let exportBar = document.getElementById("nxStoryExportBar");
      const phone = document.getElementById("storyPhone");
      if (!exportBar && phone) {
        exportBar = document.createElement("div");
        exportBar.id = "nxStoryExportBar";
        exportBar.className = "story-export-bar";
        exportBar.innerHTML = `
          <button type="button" class="btn btn-primary" id="nxBtnStoryPng">⬇ Story atual (PNG 1080×1920)</button>
          <button type="button" class="btn" id="nxBtnStoryAll">⬇ Todos os Stories</button>
        `;
        phone.appendChild(exportBar);
      }

      const btnPng = document.getElementById("nxBtnStoryPng");
      if (btnPng) {
        btnPng.onclick = async () => {
          showToast("Gerando Story em alta resolução…");
          try {
            const canvas = await nxRenderStoryCanvas(nxStoryState.index);
            await nxDownloadCanvas(canvas, `nexus_story_${appState.activeYear}_${String(nxStoryState.index + 1).padStart(2, "0")}.png`);
            showToast("✅ Story baixado!");
          } catch (err) {
            console.error(err);
            showToast("Erro ao gerar Story: " + err.message);
          }
        };
      }

      const btnAll = document.getElementById("nxBtnStoryAll");
      if (btnAll) {
        btnAll.onclick = async () => {
          const total = nxStoryState.slides.length;
          showToast(`Gerando ${total} Stories em alta resolução…`);
          try {
            for (let i = 0; i < total; i++) {
              const canvas = await nxRenderStoryCanvas(i);
              await nxDownloadCanvas(canvas, `nexus_story_${appState.activeYear}_${String(i + 1).padStart(2, "0")}.png`);
              showToast(`Baixando Story ${i + 1}/${total}…`, 1500);
              await new Promise((r) => setTimeout(r, 450));
            }
            showToast(`✅ Todos os ${total} Stories baixados!`);
          } catch (err) {
            console.error(err);
            showToast("Erro ao gerar Stories: " + err.message);
          }
        };
      }

      nxStartStoryAutoplay();
    }

    function nxBindExportButtons() {
      const btnPoster = document.getElementById("btnPoster");
      if (btnPoster) {
        const clone = btnPoster.cloneNode(true);
        btnPoster.replaceWith(clone);
        clone.addEventListener("click", () => nxOpenPosterModal());
      }

      const btnStories = document.getElementById("btnStories");
      if (btnStories) {
        const clone = btnStories.cloneNode(true);
        btnStories.replaceWith(clone);
        clone.addEventListener("click", () => nxOpenStoriesOverlay(0));
      }

      const posterFoot = document.querySelector("#posterModal .modal-foot");
      if (posterFoot && !document.getElementById("nxBtnDownloadPosterPng")) {
        const btn = document.createElement("button");
        btn.id = "nxBtnDownloadPosterPng";
        btn.className = "btn btn-primary";
        btn.textContent = "⬇ Baixar PNG (2400×1350)";
        btn.onclick = async () => {
          if (!nxPosterCanvasEl) return;
          try {
            await nxDownloadCanvas(nxPosterCanvasEl, `nexus_retrospectiva_${appState.activeYear}_poster_horizontal.png`);
            showToast("✅ Pôster baixado em alta resolução!");
          } catch (err) {
            showToast("Erro ao baixar pôster: " + err.message);
          }
        };
        posterFoot.insertBefore(btn, posterFoot.firstChild);
      }

      const printBtn = document.getElementById("printPosterBtn");
      if (printBtn) {
        const clone = printBtn.cloneNode(true);
        printBtn.replaceWith(clone);
        clone.addEventListener("click", () => window.print());
      }

      const closeStory = document.getElementById("storyCloseBtn");
      if (closeStory) {
        const clone = closeStory.cloneNode(true);
        closeStory.replaceWith(clone);
        clone.addEventListener("click", () => {
          nxStopStoryAutoplay();
          document.getElementById("storiesOverlay").classList.remove("open");
        });
      }

      const pauseBtn = document.getElementById("storyPauseBtn");
      if (pauseBtn) {
        const clone = pauseBtn.cloneNode(true);
        pauseBtn.replaceWith(clone);
        clone.addEventListener("click", () => {
          nxStoryState.paused = !nxStoryState.paused;
          clone.textContent = nxStoryState.paused ? "▶" : "⏸";
        });
      }

      const prevZone = document.getElementById("storyPrevZone");
      if (prevZone) {
        prevZone.onclick = () => {
          if (nxStoryState.index > 0) {
            nxStoryState.index--;
            nxRenderStoryCurrentDom();
            nxStoryState.progressStart = Date.now();
          }
        };
      }

      const nextZone = document.getElementById("storyNextZone");
      if (nextZone) {
        nextZone.onclick = () => {
          if (nxStoryState.index < nxStoryState.slides.length - 1) {
            nxStoryState.index++;
            nxRenderStoryCurrentDom();
            nxStoryState.progressStart = Date.now();
          } else {
            nxStopStoryAutoplay();
          }
        };
      }
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", nxBindExportButtons);
    } else {
      nxBindExportButtons();
    }

    /* =====================================================================
       INICIALIZAÇÃO
       ===================================================================== */
    applyTheme(prefs.theme);
    bindEvents();
    renderAll();
    loadCoversMap().then(() => renderAll());
    loadYtmUploadsMapFile();
  })();