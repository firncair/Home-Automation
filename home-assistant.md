### UPGRADE
```
sudo docker pull ghcr.io/home-assistant/home-assistant:stable
sudo docker stop homeassistant
sudo docker rm homeassistant
sudo docker run -d   --name homeassistant   --privileged   --restart=unless-stopped   -e TZ=Europe/Berlin   -v /var/opt/homeassistant:/config   -v /run/dbus:/run/dbus:ro   --network=host   ghcr.io/home-assistant/home-assistant:stable
```


### UPGRADE HOME BRIDGE
```
sudo docker pull ghcr.io/homebridge/homebridge:latest
sudo docker stop homebridge
sudo docker rm homebridge
sudo docker run -d   --name homebridge   --privileged   --restart=unless-stopped   -e TZ=Europe/Berlin   --network=host   -v /var/lib/homebridge:/homebridge   ghcr.io/homebridge/homebridge:latest
```
