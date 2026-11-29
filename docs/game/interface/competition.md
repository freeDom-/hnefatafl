# Arena: competition surfaces

[Interface index](README.md) · [Ratings](../ratings.md) · [Leagues](../leagues.md) · [Player tournaments](../tournaments.md)

## Statistics

**Purpose:** personal results from your authoritative seat. **Access:**
`/statistics` and **Statistics** in the Arena navigation.

![Personal statistics](../../assets/game/kings-table-statistics.jpg)

**Main functionality:** **Singleplayer**, **Multiplayer** and **Local 1v1** tabs;
ruleset filter; outcome distribution plus overall, attacker and defender tables
(games, wins, losses, draws, win rate, average length). Singleplayer adds
expandable per-AI-opponent breakdowns with the same metrics. Tabs/filter stay in
the URL. The Local 1v1 tab hides the ruleset filter and shows one account-wide totals
table; rating history appears on the Multiplayer tab.

**Controls and restrictions:** statistics are account-relative; local 1v1 is never
mixed with online or account single-player data.

## Leaderboard

**Purpose:** rated standings and your own rank. **Access:** `/leaderboard` and
**Leaderboard** under **Trials of Valor**.

![Leaderboard standings](../../assets/game/game-leaderboard.jpg)

**Main functionality:** one list per ruleset, qualified/provisional markers,
pagination and a separate own-rank row when outside the page. The last valid ruleset
choice is remembered per browser; Copenhagen is the default.

**Controls and restrictions:** only rated online/league results count; tournament
legs and historical casual records do not. Role-specific win rates are shown on the
statistics and online surfaces:
[Kings Table](../../assets/game/role-win-rates/kings-table-desktop.webp) ·
[Iron Ash](../../assets/game/role-win-rates/iron-ash-desktop.webp) ·
[Saga Hall](../../assets/game/role-win-rates/saga-hall-desktop.webp) ·
[Classic Table](../../assets/game/role-win-rates/classic-table-desktop.webp); mobile:
[Iron Ash compact](../../assets/game/role-win-rates/iron-ash-compact-mobile.webp) ·
[Saga Hall](../../assets/game/role-win-rates/saga-hall-large-mobile.webp) ·
[online Saga Hall](../../assets/game/role-win-rates/saga-hall-online-large-mobile.webp).
See [ratings](../ratings.md).

## Leagues

**Purpose:** seasonal progress, queue, standings and history. **Access:** `/leagues`
and **Leagues** under **Trials of Valor**.

![Leagues season, progression, standings, history and administration](../../assets/game/game-leagues.jpg)

**Main functionality:** current UTC season; ruleset selector; personal points,
tier, qualification and rank; **Join queue**; qualified standings; match history with
official result, seasonal scoring and game/replay links; administrator health and
recovery controls for authorized accounts.

**Controls and restrictions:** queue expires after ten minutes or at the season
boundary; one active league game; only verified, eligible humans. League games are
rated, but league points are a separate seasonal score. See [leagues](../leagues.md).

## Player tournaments

**Purpose:** discover, register for and follow human double-elimination tournaments.
**Access:** `/player-tournaments` and **Player tournaments** under **Trials of
Valor**; a selected tournament uses its own URL.

![Player tournaments bracket](../../assets/game/iron-ash-player-tournaments.webp)

**Main functionality:** open/upcoming tournaments, registration, entrants and seeds,
round advancement, winners/losers bracket, match links, results and an accessible
list alternative. Creators see start/reschedule actions when eligible; administrators
also see moderation controls.

**Controls and restrictions:** tournament legs are unrated. There is no separate
registration deadline: registration stays open until the tournament fills or starts.
An optional planned start controls automatic start; a missed start does not close
registration. Creators can reschedule or manually start eligible tournaments;
administrator moderation is separate. Settlement/corrections are authoritative and
audited. See [tournament policy](../tournaments.md).
Themes: [Kings Table](../../assets/game/kings-table-player-tournaments.webp) ·
[Saga Hall](../../assets/game/saga-hall-player-tournaments.webp) ·
[Classic Table](../../assets/game/classic-table-player-tournaments.webp). See
[player tournaments](../tournaments.md).
