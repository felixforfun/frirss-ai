/**
 * Types partagés du domaine FriRSS.
 *
 * Source de vérité unique pour la forme des données qui circulent entre
 * l'API greader/backend, les stores et les composants. Importés au fur et à
 * mesure de la migration TypeScript.
 */

// ── Filtres de vue ───────────────────────────────────────────────────
export type Filter = 'all' | 'unread' | 'interesting' | 'starred' | 'readlater' | 'recentlyread' | 'infrequent';

// ── Article normalisé (sortie de normalizeArticle) ───────────────────
export interface Article {
  id: string;
  title: string;
  summary: string;
  content: string;
  author: string;
  url: string;
  /** Titre de la source (origin.title) */
  source: string;
  /** streamId de la source (origin.streamId) — clé des compteurs non-lus */
  sourceId: string;
  /**
   * Cible canonique résolue pour les articles Techmeme : l'URL de l'article
   * original chez l'éditeur. Laissée vide pour tout article dont l'`url`
   * pointe déjà chez l'éditeur ; les actions utilisateur et l'affichage
   * préfèrent cette cible quand elle existe, SANS remplacer l'identité
   * FreshRSS (`id`, état lu/favori/labels — l'item Techmeme reste la
   * source d'enregistrement).
   */
  canonicalUrl?: string;
  /** Timestamp en millisecondes */
  published: number;
  /**
   * L'élément n'avait pas de date de publication : `published` vaut alors
   * l'heure du chargement (repli d'affichage), pas une vraie date.
   */
  publishedMissing?: boolean;
  read: boolean;
  starred: boolean;
  /** IDs de labels (user/-/label/…) portés par l'article */
  labels: string[];
  /** Catégories hors état/label */
  tags: string[];
  /**
   * Story grouping (server full-text clustering): present only on the
   * canonical article of a displayed story. Non-canonical members are
   * collapsed into this row; `members` carries the hydrated articles so
   * the fold-out can render them.
   */
  story?: {
    clusterId: string;
    members: Article[];
    origins: number;
    publishers: string[];
    wire: boolean;
  };
}

// ── Abonnements / flux ───────────────────────────────────────────────
export interface FeedCategory {
  id: string;
  label?: string;
}

export interface Subscription {
  id: string;
  title: string;
  url?: string;
  htmlUrl?: string;
  iconUrl?: string;
  categories?: FeedCategory[];
}

export interface UnreadCount {
  id: string;
  count: number;
  newestItemTimestampUsec?: string;
}

export interface Tag {
  id: string;
  type?: string;
}

// ── Réponses brutes de l'API Google Reader ───────────────────────────
export interface GReaderItem {
  id: string;
  title?: string;
  summary?: { content?: string };
  content?: { content?: string };
  author?: string;
  canonical?: { href: string }[];
  alternate?: { href: string }[];
  origin?: { title?: string; streamId?: string };
  published?: number;
  categories?: string[];
}

export interface GReaderStream {
  items: GReaderItem[];
  continuation: string | null;
}

// ── Thèmes ───────────────────────────────────────────────────────────
export interface Theme {
  name: string;
  colors: Record<string, string>;
  fontSizes: Record<string, string>;
  /** Font family preset IDs for each app area. Optional for older saved themes. */
  fontFamilies?: Record<string, string>;
}

/** Couleur d'un label (Préférences > couleurs de labels). */
export interface LabelColor {
  color: string;
  inherit?: boolean;
}

// ── Backend (FriRSS) ─────────────────────────────────────────────────
export type Role = 'admin' | 'user';
export type AuthProvider = 'local' | 'oidc';

export interface User {
  id: number;
  username: string;
  email?: string | null;
  display_name?: string;
  role: Role;
  active?: number | boolean;
  auth_provider?: AuthProvider;
}

/** Connexion FreshRSS configurée (le token n'est jamais exposé au client). */
export interface ServerConnection {
  id: number;
  name?: string;
  url: string;
  freshrss_user: string;
  is_default?: number | boolean;
  has_token?: boolean;
  has_refresh_token?: boolean;
}

export interface AuthStatus {
  hasUsers: boolean;
  registrationEnabled: boolean;
  loginAnimation?: string;
}

export interface AuthSession {
  token: string;
  expiresAt: string;
  user: User;
  isFirstUser?: boolean;
}

// ── Sauvegarde & restauration ────────────────────────────────────────
export interface BackupEnvelope {
  format: string;
  version: number;
  createdAt: string;
  appVersion: string;
  kdf: { algo: string; N: number; r: number; p: number; salt: string };
  cipher: string;
  iv: string;
  tag: string;
  payload: string;
}

export interface RestoreSummary {
  summary: { users: number; servers: number; environment: Record<string, string> };
  createdAt: string | null;
  appVersion: string | null;
}
