const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const sqlite3 = require('sqlite3').verbose();
const cookieParser = require('cookie-parser');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const {apps} = require("./ecosystem.config");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3001;

// --- 1. GESTION DES CHEMINS PERSISTANTS (Local vs PM2 /current) ---
const isDeployedCurrent = path.basename(__dirname) === 'current';
const persistentDir = isDeployedCurrent
    ? path.resolve(__dirname, '..')
    : __dirname;

const localCodePath = path.join(__dirname, 'code.json');
const codePath = process.env.CODE_JSON_PATH
    ? path.resolve(process.env.CODE_JSON_PATH)
    : (fs.existsSync(localCodePath) ? localCodePath : path.resolve(__dirname, '..', 'code.json'));

const dbPath = process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(persistentDir, 'main.db');

let config = {
    address: `http://localhost:${PORT}`,
    client_id: '',
    code_secret: 'dev-secret-foyer-v2',
    vapidPublicKey: ''
};

if (fs.existsSync(codePath)) {
    try {
        const rawConfig = JSON.parse(fs.readFileSync(codePath, 'utf8'));
        config = { ...config, ...rawConfig };
    } catch (err) {
        console.error(`[ERREUR] Impossible de lire ${codePath} :`, err.message);
    }
} else {
    console.error(`[ERREUR] code.json introuvable ici : ${codePath}`);
}

// --- 2. INITIALISATION DE LA BASE DE DONNÉES SQLITE ---
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('[DB] Erreur ouverture SQLite :', err.message);
    } else {
        console.log(`[DB] Base SQLite connectée : ${dbPath}`);
    }
});

// Fonctions utilitaires SQLite en async/await (réutilisables pour la suite)
const dbRun = (sql, params = []) =>
    new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });

const dbGet = (sql, params = []) =>
    new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });

const dbAll = (sql, params = []) =>
    new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
        });
    });

db.serialize(() => {
    db.run(`
    CREATE TABLE IF NOT EXISTS users (
      uuid TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      first_name TEXT,
      last_name TEXT,
      classe TEXT DEFAULT '',
      code_barre TEXT DEFAULT '',
      admin INTEGER DEFAULT 0,
      picture TEXT DEFAULT '',
      birthday INTEGER DEFAULT 0,
      birthmonth INTEGER DEFAULT 0,
      token TEXT
    )
  `);
});

// --- 3. MIDDLEWARES EXPRESS ---
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser(config.code_secret));
app.use(express.static(path.join(__dirname, 'public')));

// Middleware pour récupérer l'utilisateur connecté sur chaque requête
app.use(async (req, res, next) => {
    try {
        const token = req.signedCookies.foyer_session;
        if (token) {
            req.user = await dbGet('SELECT * FROM users WHERE token = ?', [token]);
        }
    } catch (err) {
        console.error('[Auth] Erreur lecture session :', err);
    }
    next();
});

// --- 4. ROUTES D'AUTHENTIFICATION & API ---

// Récupérer le profil connecté
app.get('/api/me', (req, res) => {
    if (!req.user) {
        return res.json({ user: null });
    }
    const { token, ...safeUser } = req.user;
    res.json({ user: safeUser });
});

// Connexion rapide de test (Admin ou Élève)
app.post('/api/dev-login', async (req, res) => {
    try {
        const isAdmin = req.body.role === 'admin';
        const email = isAdmin
            ? 'admin.test@stemariebeaucamps.fr'
            : 'eleve.test@stemariebeaucamps.fr';
        const token = uuidv4();

        let user = await dbGet('SELECT * FROM users WHERE email = ?', [email]);

        if (!user) {
            await dbRun(
                `INSERT INTO users (uuid, email, first_name, last_name, classe, admin, picture, token)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    uuidv4(),
                    email,
                    isAdmin ? 'Admin' : 'Élève',
                    'Test',
                    isAdmin ? 'Staff' : 'Terminale',
                    isAdmin ? 1 : 0,
                    '',
                    token
                ]
            );
        } else {
            await dbRun('UPDATE users SET token = ?, admin = ? WHERE email = ?', [
                token,
                isAdmin ? 1 : 0,
                email
            ]);
        }

        res.cookie('foyer_session', token, {
            httpOnly: true,
            signed: true,
            sameSite: 'lax',
            maxAge: 30 * 24 * 60 * 60 * 1000
        });

        res.json({ ok: true });
    } catch (err) {
        console.error('[DevLogin] Erreur :', err);
        res.status(500).json({ error: 'Erreur lors de la connexion de test' });
    }
});

// Déconnexion
app.post('/api/logout', (req, res) => {
    res.clearCookie('foyer_session');
    res.json({ ok: true });
});

// Démarrer la connexion Google OAuth2
app.get('/connexion/apigoogle', (req, res) => {
    if (!config.client_id) {
        return res.status(500).send('client_id manquant dans code.json');
    }

    const baseUrl = (config.address || `http://localhost:${PORT}`).replace(/\/$/, '');
    const redirectUri = `${baseUrl}/connexion/oauth2callback`;

    // Mémorise si l'utilisateur vient de /v2/ ou de /
    const referer = req.get('referer') || '/';
    const returnPath = referer.includes('/v2') ? '/v2/' : '/';
    res.cookie('oauth_return', returnPath, { httpOnly: true, maxAge: 10 * 60 * 1000 });

    const params = new URLSearchParams({
        client_id: config.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        hd: 'stemariebeaucamps.fr',
        prompt: 'select_account'
    });

    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

// Retour de Google OAuth2
app.get('/connexion/oauth2callback', async (req, res) => {
    const code = req.query.code;
    const returnPath = req.cookies.oauth_return || '/';
    res.clearCookie('oauth_return');

    if (!code) {
        return res.redirect(`${returnPath}?error=google_cancelled`);
    }

    try {
        const baseUrl = (config.address || `http://localhost:${PORT}`).replace(/\/$/, '');
        const redirectUri = `${baseUrl}/connexion/oauth2callback`;

        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                code,
                client_id: config.client_id,
                client_secret: config.code_secret,
                redirect_uri: redirectUri,
                grant_type: 'authorization_code'
            })
        });

        const tokenData = await tokenRes.json();
        if (!tokenData.access_token) {
            throw new Error('Impossible de récupérer le token Google');
        }

        const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
            headers: { Authorization: `Bearer ${tokenData.access_token}` }
        });
        const profile = await profileRes.json();

        // Vérification stricte du domaine de l'établissement
        if (!profile.email || !profile.email.endsWith('@stemariebeaucamps.fr')) {
            return res.redirect(`${returnPath}?error=domaine_interdit`);
        }

        const sessionToken = uuidv4();
        const existingUser = await dbGet('SELECT * FROM users WHERE email = ?', [profile.email]);

        if (!existingUser) {
            await dbRun(
                `INSERT INTO users (uuid, email, first_name, last_name, picture, admin, token)
         VALUES (?, ?, ?, ?, ?, 0, ?)`,
                [
                    uuidv4(),
                    profile.email,
                    profile.given_name || '',
                    profile.family_name || '',
                    profile.picture || '',
                    sessionToken
                ]
            );
        } else {
            await dbRun(
                'UPDATE users SET first_name = ?, last_name = ?, picture = ?, token = ? WHERE email = ?',
                [
                    profile.given_name || existingUser.first_name,
                    profile.family_name || existingUser.last_name,
                    profile.picture || existingUser.picture,
                    sessionToken,
                    profile.email
                ]
            );
        }

        res.cookie('foyer_session', sessionToken, {
            httpOnly: true,
            signed: true,
            sameSite: 'lax',
            maxAge: 30 * 24 * 60 * 60 * 1000
        });

        res.redirect(returnPath);
    } catch (err) {
        console.error('[OAuth] Erreur callback Google :', err);
        res.redirect(`${returnPath}?error=oauth_failed`);
    }
});

// --- 5. SOCKET.IO (Prêt pour le temps réel et la douchette) ---
io.on('connection', (socket) => {
    console.log(`[Socket] Client connecté : ${socket.id}`);
});

// --- 6. DÉMARRAGE DU SERVEUR ---
server.listen(PORT, () => {
    console.log(`Serveur Foyer V2 démarré sur le port ${PORT}`);
});