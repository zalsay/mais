# Include inside the Mais HTTPS server block. Define mais_hub_upstream in http {}.
location ~ ^/api/nodes/[^/]+/rpc$ {
    gzip on;
    gzip_types application/json;
    gzip_min_length 4096;
    gzip_vary on;
    proxy_pass http://mais_hub_upstream;
}
