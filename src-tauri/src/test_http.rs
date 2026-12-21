//! One response per listener. Dropping the listener after accept makes extra downloads fail.
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    task::JoinHandle,
};

/// Serve one HTTP response on loopback. A longer declared length simulates a broken transfer.
pub(crate) async fn serve_once(
    status: &str,
    body: &[u8],
    content_length: Option<usize>,
) -> (String, JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let length = content_length.unwrap_or(body.len());
    let header =
        format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n");
    let body = body.to_vec();
    let task = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        drop(listener);
        let mut stream = BufReader::new(socket);
        let mut request = String::new();
        stream.read_line(&mut request).await.unwrap();
        loop {
            let mut line = String::new();
            assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
            if line == "\r\n" {
                break;
            }
        }
        stream.get_mut().write_all(header.as_bytes()).await.unwrap();
        stream.get_mut().write_all(&body).await.unwrap();
        stream.get_mut().shutdown().await.unwrap();
        request
    });
    (origin, task)
}

/// Generate a small, reproducible JPEG without depending on network or platform assets.
pub(crate) fn jpeg(value: u8) -> Vec<u8> {
    let mut data = std::io::Cursor::new(Vec::new());
    image::RgbImage::from_pixel(16, 9, image::Rgb([value, 0, 0]))
        .write_to(&mut data, image::ImageFormat::Jpeg)
        .unwrap();
    data.into_inner()
}
