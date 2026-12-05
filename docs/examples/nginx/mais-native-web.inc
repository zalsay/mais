# Include from http {}. These maps retain the original escaped URI (including the query string).
map $request_uri $mais_native_route {
    default "";
    ~^/mais-dsh/(?<mais_native_id>[A-Za-z0-9_-]+)/ $mais_native_id;
}
map $request_uri $mais_native_suffix {
    default "";
    ~^/mais-dsh/[A-Za-z0-9_-]+(?<mais_native_target>/.*)$ $mais_native_target;
}
map $http_upgrade $mais_native_connection {
    default upgrade;
    '' close;
}
map $http_origin $mais_native_bad_origin {
    default 1;
    '' 0;
    'https://mais.example.com' 0; # substitute the configured public origin
}

# Put the locations below inside the Mais HTTPS server {} (not in http {}).
# Replace the legacy shared /mais-dsh proxy; do not leave a fallback to :3080.
# Replace the example Hub address where necessary.
#
# location = /_mais_internal/native-web { return 404; }
# location = /_mais_proxy/native-web {
#     internal;
#     proxy_pass http://172.18.0.1:4080/_mais_internal/native-web;
#     proxy_method GET;
#     proxy_pass_request_body off;
#     proxy_pass_request_headers off;
#     proxy_set_header Content-Length '';
#     proxy_set_header Cookie $http_cookie;
#     proxy_set_header X-Mais-Native-Route $mais_native_route;
#     # A root-only include sets: proxy_set_header X-Mais-Native-Proxy '<same value as Hub env>';
#     include /etc/nginx/mais-native-proxy-secret.inc;
#     proxy_connect_timeout 3s;
#     proxy_read_timeout 6s;
# }
#
# location = /mais-dsh { return 404; }
# location ^~ /mais-dsh/ {
#     if ($mais_native_route = '') { return 404; }
#     if ($mais_native_suffix = '') { return 404; }
#     if ($mais_native_bad_origin = 1) { return 403; }
#     auth_request /_mais_proxy/native-web;
#     auth_request_set $mais_native_origin $upstream_http_x_mais_native_origin;
#     auth_request_set $mais_native_authority $upstream_http_x_mais_native_authority;
#     auth_request_set $mais_native_cookie $upstream_http_x_mais_native_cookie;
#     proxy_pass $mais_native_origin$mais_native_suffix;
#     proxy_http_version 1.1;
#     proxy_set_header Host $mais_native_authority;
#     proxy_set_header X-Forwarded-Host $mais_native_authority;
#     proxy_set_header X-Forwarded-Proto $scheme;
#     proxy_set_header Upgrade $http_upgrade;
#     proxy_set_header Connection $mais_native_connection;
#     proxy_set_header Cookie $mais_native_cookie;
#     proxy_set_header Authorization '';
#     proxy_set_header X-Mais-Native-Proxy '';
#     proxy_set_header X-Mais-Native-Route '';
#     proxy_hide_header Set-Cookie;
#     proxy_hide_header Cache-Control;
#     add_header Cache-Control 'private, no-store' always;
#     proxy_cache off;
#     proxy_buffering off;
#     proxy_read_timeout 3600s;
#     proxy_send_timeout 3600s;
# }
