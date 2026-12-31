// Detached signatures must be verified with an independently provisioned trusted key.
const crypto=require('node:crypto');
function verifyAuthenticity({build,sha256,signature,publicKey}={}){
 if(!/^[a-f0-9]{12}$/.test(build)||!/^[a-f0-9]{64}$/.test(sha256)||typeof signature!=='string'||signature.length>128||!publicKey)return false;
 try{
 const key=crypto.createPublicKey(publicKey);if(key.asymmetricKeyType!=='ed25519')return false;
 const sig=Buffer.from(signature,'base64');if(sig.length!==64)return false;
 return crypto.verify(null,Buffer.from('NodeCastEnhanced-Setup.exe\n'+build+'\n'+sha256+'\n'),key,sig);
 }catch{return false;}
}
module.exports={verifyAuthenticity};
