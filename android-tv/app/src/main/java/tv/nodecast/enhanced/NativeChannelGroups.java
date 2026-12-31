package tv.nodecast.enhanced;

import java.util.*;
import java.util.regex.*;
import org.json.*;

/** Conservative page-local grouping; never infer identity from name alone. */
final class NativeChannelGroups {
    private static final String QUALITY="4K|UHD|FHD|HD|SD|RAW|HEVC|H\\.?265|H\\.?264|1080[PI]|720P|2160P|480[PI]|576[PI]";
    private static final Pattern PREFIX=Pattern.compile("^("+QUALITY+")\\s*[-|:]\\s*",Pattern.CASE_INSENSITIVE);
    private static final Pattern SUFFIX=Pattern.compile("(?:\\s+|\\s*[-|]\\s*|\\s*\\[|\\s*\\()("+QUALITY+")(?:\\]|\\))?$",Pattern.CASE_INSENSITIVE);
    static String[] identity(String name){
        String base=name.trim();TreeSet<String> tags=new TreeSet<>();
        Matcher m=PREFIX.matcher(base);
        while(m.find()){tags.add(m.group(1).toUpperCase(Locale.ROOT));base=base.substring(m.end()).trim();m=PREFIX.matcher(base);}
        m=SUFFIX.matcher(base);
        while(m.find()){tags.add(m.group(1).toUpperCase(Locale.ROOT));base=base.substring(0,m.start()).trim();m=SUFFIX.matcher(base);}
        return new String[]{base.toLowerCase(Locale.ROOT).replaceAll("\\s+"," "),String.join(",",tags)};
    }
    static List<List<JSONObject>> group(JSONArray rows){
        List<List<JSONObject>> result=new ArrayList<>();
        Map<List<String>,List<JSONObject>> buckets=new HashMap<>();
        Map<List<String>,Set<String>> signatures=new HashMap<>();
        if(rows==null)return result;
        for(int i=0;i<rows.length();i++){
            JSONObject row=rows.optJSONObject(i);if(row==null)continue;
            String[] identity=identity(row.optString("name"));
            String epg=row.optString("epg_channel_id",""),category=row.optString("category_id","");
            if(row.isNull("epg_channel_id")||row.isNull("category_id")||epg.isEmpty()||category.isEmpty()||identity[0].isEmpty()||row.optString("stream_id").isEmpty()){
                result.add(new ArrayList<>(Collections.singletonList(row)));continue;
            }
            List<String> key=Arrays.asList(category,epg,identity[0]);
            List<JSONObject> bucket=buckets.get(key);
            if(bucket==null){
                bucket=new ArrayList<>();buckets.put(key,bucket);result.add(bucket);signatures.put(key,new HashSet<>());
            }
            if(!signatures.get(key).add(identity[1])){
                // Same-quality duplicates remain independently selectable.
                result.add(new ArrayList<>(Collections.singletonList(row)));
            }else bucket.add(row);
        }
        return result;
    }
}
