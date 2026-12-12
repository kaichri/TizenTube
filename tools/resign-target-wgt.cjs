'use strict';

const fs = require('node:fs/promises');
const {createRequire} = require('node:module');

async function main() {
    const [anchor, input, output, authorProfile, distributorPath, duid] = process.argv.slice(2);
    if (!duid) throw new Error('Expected signer anchor, paths and target DUID.');
    const load = createRequire(anchor);
    const forge = load('node-forge');
    const JSZip = load('jszip');
    const {Signature} = load('tizen');
    const profile = JSON.parse(await fs.readFile(authorProfile, 'utf8'));
    process.stdin.setEncoding('utf8');
    let password = '';
    for await (const chunk of process.stdin) password += chunk;
    const decode = (data, passphrase) =>
        forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(data.toString('latin1')), false, passphrase);
    const author = decode(Buffer.from(profile.authorCert, 'base64'), profile.password);
    const distributor = decode(await fs.readFile(distributorPath), password.replace(/\r?\n$/, ''));
    const bagType = forge.pki.oids.certBag;
    const certificate = distributor.getBags({bagType})[bagType][0].cert;
    const entries = certificate.getExtension('subjectAltName')?.altNames ?? [];
    if (!entries.some(entry => entry.type === 6 && entry.value.toUpperCase() === 'URN:TIZEN:DEVICEID=' + duid.toUpperCase())) {
        throw new Error('Distributor certificate does not cover this device.');
    }
    if (!certificate.issuer.getField('CN')?.value.includes('Partner')) {
        throw new Error('A Samsung Partner distributor certificate is required.');
    }
    const now = new Date();
    for (const leaf of [author.getBags({bagType})[bagType][0].cert, certificate]) {
        if (now < leaf.validity.notBefore || now > leaf.validity.notAfter) throw new Error('A signing certificate is outside its validity period.');
    }
    const source = await JSZip.loadAsync(await fs.readFile(input));
    const files = Object.values(source.files).filter(file => !file.dir && !/^(?:author-signature|signature\d+)\.xml$/i.test(file.name));
    const payload = await Promise.all(files.map(async file => ({
        uri: encodeURIComponent(file.name),
        data: await file.async('nodebuffer')
    })));
    const authorSigned = await new Signature('AuthorSignature', payload).sign(author);
    const sealed = await new Signature('DistributorSignature', authorSigned).sign(distributor);
    const archive = new JSZip();
    for (const entry of sealed) archive.file(decodeURIComponent(entry.uri), entry.data);
    await fs.writeFile(output, await archive.generateAsync({type: 'nodebuffer', compression: 'DEFLATE'}), {flag: 'wx'});
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
