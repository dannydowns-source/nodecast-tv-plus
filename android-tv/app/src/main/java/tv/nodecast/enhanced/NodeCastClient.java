package tv.nodecast.enhanced;

import java.net.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import org.json.*;

final class NodeCastClient {
    private final URI base;
    private final CookieManager cookies = new CookieManager(null, CookiePolicy.ACCEPT_ORIGINAL_SERVER);
    NodeCastClient(String address) throws Exception {
        base = new URI(address.trim().replaceAll("/+$","") + "/");
        if (!"https".equalsIgnoreCase(base.getScheme()) || base.getHost()==null ||
            base.getUserInfo()!=null || base.getQuery()!=null || base.getFragment()!=null)
            throw new IOException("An HTTPS server address is required.");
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
