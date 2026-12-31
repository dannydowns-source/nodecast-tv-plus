package tv.nodecast.enhanced;

import java.net.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import org.json.*;

final class NodeCastClient {
    private final URI base;
    private final CookieManager cookies = new CookieManager(null, CookiePolicy.ACCEPT_ORIGINAL_SERVER);
    private final javax.net.ssl.X509TrustManager trust;
    private final javax.net.ssl.SSLSocketFactory sockets;
    NodeCastClient(String address,String fingerprint) throws Exception {
        String pin=fingerprint.replace(":","").replace(" ","").trim();
        if(!pin.matches("[0-9a-fA-F]{64}"))throw new IOException("Enter the Windows certificate SHA-256 fingerprint.");
        final byte[] expected=new byte[32];
        for(int i=0;i<32;i++)expected[i]=(byte)Integer.parseInt(pin.substring(i*2,i*2+2),16);
        trust=new javax.net.ssl.X509TrustManager(){
            public java.security.cert.X509Certificate[] getAcceptedIssuers(){return new java.security.cert.X509Certificate[0];}
            public void checkClientTrusted(java.security.cert.X509Certificate[] chain,String type)throws java.security.cert.CertificateException{throw new java.security.cert.CertificateException("Client certificates unsupported");}
            public void checkServerTrusted(java.security.cert.X509Certificate[] chain,String type)throws java.security.cert.CertificateException{
                try{
                    if(chain==null||chain.length==0)throw new java.security.cert.CertificateException("Missing server certificate");
                    chain[0].checkValidity();
                    byte[] actual=java.security.MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                    if(!java.security.MessageDigest.isEqual(expected,actual))throw new java.security.cert.CertificateException("Server fingerprint mismatch");
                }catch(java.security.GeneralSecurityException e){throw new java.security.cert.CertificateException(e);}
            }
        };
        javax.net.ssl.SSLContext context=javax.net.ssl.SSLContext.getInstance("TLS");
        context.init(null,new javax.net.ssl.TrustManager[]{trust},null);
        sockets=context.getSocketFactory();
        base = new URI(address.trim());
        if (!"https".equalsIgnoreCase(base.getScheme()) || base.getHost()==null ||
            base.getUserInfo()!=null || base.getQuery()!=null || base.getFragment()!=null ||
            !(base.getPath().isEmpty() || "/".equals(base.getPath())))
            throw new IOException("An HTTPS server address is required.");
    }
    // Pair using an independently obtained 80-bit certificate code. No HTTP or credentials
    // are sent until the full certificate has been captured and pinned.
    static String pair(String address,String code) throws Exception {
        String expected=code.replace("-","").replace(" ","").toUpperCase(java.util.Locale.ROOT);
        if(!expected.matches("[0-9A-F]{20}"))throw new IOException("Enter the 20-character Windows pairing code.");
        URI uri=new URI(address.trim());
        if(!"https".equalsIgnoreCase(uri.getScheme())||uri.getHost()==null||uri.getUserInfo()!=null||uri.getQuery()!=null||uri.getFragment()!=null||!(uri.getPath().isEmpty()||"/".equals(uri.getPath())))throw new IOException("Enter the Windows HTTPS server address.");
        final String[] full={null};
        javax.net.ssl.X509TrustManager pairingTrust=new javax.net.ssl.X509TrustManager(){
            public java.security.cert.X509Certificate[] getAcceptedIssuers(){return new java.security.cert.X509Certificate[0];}
            public void checkClientTrusted(java.security.cert.X509Certificate[] chain,String type)throws java.security.cert.CertificateException{throw new java.security.cert.CertificateException("Client certificates unsupported");}
            public void checkServerTrusted(java.security.cert.X509Certificate[] chain,String type)throws java.security.cert.CertificateException{
                try{
                    if(chain==null||chain.length==0)throw new java.security.cert.CertificateException("Missing certificate");
                    chain[0].checkValidity();
                    byte[] digest=java.security.MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                    StringBuilder hex=new StringBuilder();
                    for(byte b:digest)hex.append(String.format(java.util.Locale.ROOT,"%02X",b&255));
                    String actual=hex.toString();
                    if(!java.security.MessageDigest.isEqual(expected.getBytes(StandardCharsets.US_ASCII),actual.substring(0,20).getBytes(StandardCharsets.US_ASCII)))throw new java.security.cert.CertificateException("Pairing code mismatch");
                    full[0]=actual;
                }catch(java.security.GeneralSecurityException e){throw new java.security.cert.CertificateException(e);}
            }
        };
        javax.net.ssl.SSLContext ctx=javax.net.ssl.SSLContext.getInstance("TLS");
        ctx.init(null,new javax.net.ssl.TrustManager[]{pairingTrust},null);
        try(java.net.Socket tcp=new java.net.Socket()){
            tcp.connect(new InetSocketAddress(uri.getHost(),port(uri)),10000);
            try(javax.net.ssl.SSLSocket tls=(javax.net.ssl.SSLSocket)ctx.getSocketFactory().createSocket(tcp,uri.getHost(),port(uri),true)){
                tls.setSoTimeout(10000);
                tls.startHandshake();
                if(full[0]==null)throw new IOException("Pairing certificate unavailable");
                return full[0];
            }
        }
    }
    okhttp3.OkHttpClient.Builder mediaTransport(){
        return new okhttp3.OkHttpClient.Builder().sslSocketFactory(sockets,trust).followRedirects(false).followSslRedirects(false);
    }
    URI resolve(String path) throws Exception {
        URI uri=base.resolve(path);
        if(!base.getScheme().equalsIgnoreCase(uri.getScheme()) ||
           !base.getHost().equalsIgnoreCase(uri.getHost()) || port(base)!=port(uri) ||
           uri.getUserInfo()!=null) throw new IOException("Cross-origin request blocked");
        return uri;
    }
    private static int port(URI uri){return uri.getPort()==-1?443:uri.getPort();}
    synchronized String cookieHeader(URI uri) throws Exception {
        resolve(uri.toString());
        return String.join("; ",cookies.get(uri,java.util.Collections.emptyMap()).getOrDefault("Cookie",java.util.Collections.emptyList()));
    }
    synchronized Object request(String method,String path,JSONObject body) throws Exception {
        URI uri=resolve(path);
        HttpURLConnection connection=(HttpURLConnection)uri.toURL().openConnection();
        try {
            ((javax.net.ssl.HttpsURLConnection)connection).setSSLSocketFactory(sockets);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(10000);connection.setReadTimeout(15000);
            connection.setRequestMethod(method);
            connection.setRequestProperty("Accept","application/json");
            connection.setRequestProperty("Origin",base.getScheme()+"://"+base.getRawAuthority());
            String cookie=cookieHeader(uri);
            if(!cookie.isEmpty())connection.setRequestProperty("Cookie",cookie);
            if(body!=null){
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type","application/json");
                try(OutputStream out=connection.getOutputStream()){out.write(body.toString().getBytes(StandardCharsets.UTF_8));}
            }
            int code=connection.getResponseCode();
            cookies.put(uri,connection.getHeaderFields());
            if(code<200||code>=300)throw new IOException("Server returned HTTP "+code);
            if(code==204)return new JSONObject();
            try(InputStream in=connection.getInputStream();ByteArrayOutputStream out=new ByteArrayOutputStream()){
                byte[] buffer=new byte[8192];int n;
                while((n=in.read(buffer))!=-1){if(out.size()+n>8*1024*1024)throw new IOException("Response too large");out.write(buffer,0,n);}
                return new JSONTokener(out.toString("UTF-8")).nextValue();
            }
        }finally{connection.disconnect();}
    }
    void login(String user,String password) throws Exception {
        JSONObject result=(JSONObject)request("POST","api/auth/login",new JSONObject().put("username",user).put("password",password));
        if(result.optBoolean("requiresTwoFactor"))throw new IOException("Two-factor sign-in is not supported by this client yet.");
        JSONObject session=(JSONObject)request("GET","api/auth/session",null);
        if(!session.optBoolean("authenticated"))throw new IOException("Sign-in failed");
    }
    JSONArray sources() throws Exception{return (JSONArray)request("GET","api/sources",null);}
    JSONObject channels(String source,String cursor) throws Exception{
        return (JSONObject)request("GET","api/proxy/catalogue/"+encode(source)+"/live/channels?limit=100"+(cursor==null?"":"&cursor="+encode(cursor)),null);
    }
    JSONArray favorites() throws Exception{return (JSONArray)request("GET","api/favorites/channels",null);}
    void favorite(String source,String item,boolean add) throws Exception{
        request(add?"POST":"DELETE","api/favorites",new JSONObject().put("sourceId",source).put("itemId",item).put("itemType","channel"));
    }
    JSONObject attach(String source,String item) throws Exception{
        return (JSONObject)request("POST","api/timeshift/sources/"+encode(source)+"/attach",new JSONObject().put("itemId",item));
    }
    private static String encode(String s)throws Exception{return URLEncoder.encode(s,"UTF-8").replace("+","%20");}
}
