'use strict';

// Tests de non-regression de la securite du serveur.
// Ils demarrent le serveur sur un port libre et verifient reellement :
// en-tetes de securite, nonce CSP, refus de la traversee de repertoire,
// blocage des fichiers prives, methodes interdites et HSTS.

const assert = require('node:assert');
const http = require('node:http');
const { createServer } = require('./serve');

function requete(port, chemin, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: chemin, headers },
      res => {
        const morceaux = [];
        res.on('data', morceau => morceaux.push(morceau));
        res.on('end', () => resolve({
          statut: res.statusCode,
          entetes: res.headers,
          corps: Buffer.concat(morceaux).toString('utf8')
        }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  const serveur = createServer();
  await new Promise((resolve, reject) => {
    serveur.once('error', reject);
    serveur.listen(0, '127.0.0.1', resolve);
  });
  const port = serveur.address().port;
  let controles = 0;

  const attendreStatut = async (chemin, statut, options) => {
    const reponse = await requete(port, chemin, options);
    assert.strictEqual(
      reponse.statut,
      statut,
      `${options && options.method ? options.method : 'GET'} ${chemin} doit repondre ${statut} (recu ${reponse.statut})`
    );
    controles += 1;
    return reponse;
  };

  try {
    // 1. La page d'accueil est servie avec tous les en-tetes de securite.
    const index = await attendreStatut('/', 200);
    assert.match(index.entetes['content-type'], /text\/html/, 'Accueil : type HTML attendu');
    assert.strictEqual(index.entetes['x-content-type-options'], 'nosniff');
    assert.strictEqual(index.entetes['x-frame-options'], 'DENY');
    assert.strictEqual(index.entetes['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.strictEqual(index.entetes['permissions-policy'], 'camera=(), microphone=(), geolocation=(), payment=()');
    assert.strictEqual(index.entetes['cross-origin-resource-policy'], 'same-origin');
    assert.strictEqual(index.entetes['cross-origin-opener-policy'], 'same-origin');
    assert.strictEqual(index.entetes['x-permitted-cross-domain-policies'], 'none');
    assert.strictEqual(index.entetes['x-dns-prefetch-control'], 'off');
    assert.strictEqual(index.entetes['x-xss-protection'], '0');
    assert.strictEqual(index.entetes['origin-agent-cluster'], '?1');
    controles += 10;

    // 2. La CSP interdit le script inline non signe et fournit un nonce.
    const csp = index.entetes['content-security-policy'];
    assert.ok(csp, 'En-tete Content-Security-Policy attendu');
    assert.match(csp, /default-src 'self'/, 'CSP : default-src self attendu');
    assert.match(csp, /object-src 'none'/, 'CSP : object-src none attendu');
    assert.match(csp, /frame-ancestors 'none'/, 'CSP : frame-ancestors none attendu');
    const scriptSrc = csp.split(';').map(directive => directive.trim())
      .find(directive => directive.startsWith('script-src '));
    assert.ok(scriptSrc, 'CSP : directive script-src attendue');
    assert.ok(!/'unsafe-inline'/.test(scriptSrc), 'CSP : unsafe-inline interdit dans script-src');
    assert.ok(!/'unsafe-eval'/.test(scriptSrc), 'CSP : unsafe-eval interdit');
    const nonce = (scriptSrc.match(/'nonce-([^']+)'/) || [])[1];
    assert.ok(nonce && nonce.length >= 16, 'CSP : nonce aleatoire attendu');
    controles += 6;

    // 3. Le nonce est bien injecte sur les scripts inline des pages de partage.
    const partage = await attendreStatut('/p/etude-d-elohim-a-dieu.html', 200);
    const cspPartage = partage.entetes['content-security-policy'];
    const noncePartage = (cspPartage.match(/'nonce-([^']+)'/) || [])[1];
    assert.ok(noncePartage && partage.corps.includes(`nonce="${noncePartage}"`), 'Le HTML doit porter le nonce de sa propre reponse');
    const scriptSansNonce = /<script(?![^>]*\bsrc=)(?![^>]*\bnonce=)/i.test(partage.corps);
    assert.ok(!scriptSansNonce, 'Aucun script inline sans nonce ne doit etre servi');
    controles += 2;

    // 4. HSTS absent en HTTP simple, present derriere un proxy HTTPS.
    assert.strictEqual(index.entetes['strict-transport-security'], undefined, 'HSTS interdit en HTTP simple');
    const https = await requete(port, '/', { headers: { 'x-forwarded-proto': 'https' } });
    assert.strictEqual(https.entetes['strict-transport-security'], 'max-age=63072000; includeSubDomains; preload');
    controles += 2;

    // 5. Fichiers internes, secrets et dependances inaccessibles.
    for (const chemin of [
      '/serve.js',
      '/package.json',
      '/package-lock.json',
      '/node_modules/acorn/package.json',
      '/test-securite.js'
    ]) {
      await attendreStatut(chemin, 404);
    }

    // 6. Traversee de repertoire et fichiers caches rejetes.
    for (const chemin of [
      '/.gitignore',
      '/.git/config',
      '/.env',
      '/.idea/workspace.xml',
      '/../package.json',
      '/%2e%2e/package.json',
      '/images/..%2fserve.js'
    ]) {
      await attendreStatut(chemin, 400);
    }

    // 7. Encodage malforme rejete proprement.
    await attendreStatut('/%E0%A4%A', 400);

    // 8. Ressource whitelistee servie avec un cache long, mais revalidee pour le JS.
    const script = await attendreStatut('/app.js', 200);
    assert.match(script.entetes['content-type'], /text\/javascript/);
    assert.strictEqual(script.entetes['cache-control'], 'no-cache');
    const image = await attendreStatut('/images/partages/defaut.jpg', 200);
    assert.match(image.entetes['cache-control'], /max-age=604800/);
    controles += 2;

    // 9. Methodes d'ecriture refusees.
    for (const methode of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const reponse = await attendreStatut('/', 405, { method: methode });
      assert.strictEqual(reponse.entetes.allow, 'GET, HEAD', 'Allow doit enumerer GET, HEAD');
    }

    // 10. HEAD renvoie les en-tetes sans corps.
    const tete = await requete(port, '/', { method: 'HEAD' });
    assert.strictEqual(tete.statut, 200, 'HEAD / doit repondre 200');
    assert.strictEqual(tete.corps, '', 'HEAD ne doit pas renvoyer de corps');
    controles += 2;

    // 11. Fichier inconnu non publie = 404.
    await attendreStatut('/inconnu.html', 404);

    console.log(`OK — ${controles} controle(s) de securite passes.`);
  } finally {
    await new Promise(resolve => serveur.close(resolve));
  }
}

if (require.main === module) {
  main().catch(erreur => {
    console.error('ECHEC des tests de securite :', erreur.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
