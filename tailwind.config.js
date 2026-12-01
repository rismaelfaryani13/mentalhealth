module.exports = {
    content: ['./index.html', './app.js'],
    theme: {
        extend: {
            colors: {
                softblue: '#A8C5FF',
                buttercream: '#FFF3D6',
                appbg: '#F8FAFD',
                appcard: '#FFFFFF',
                appborder: '#E9EEF7',
                textprimary: '#1E293B',
                textsecondary: '#64748B',
                appsuccess: '#86EFAC',
                appwarning: '#FCD34D',
                appdanger: '#FCA5A5',
            },
            fontFamily: {
                sans: ['"Plus Jakarta Sans"', 'Poppins', 'sans-serif'],
            },
            borderRadius: {
                '3xl': '1.5rem',
                '4xl': '2rem',
                '32': '32px',
            },
            boxShadow: {
                soft: '0 10px 30px -5px rgba(168, 197, 255, 0.25), 0 4px 12px -2px rgba(0, 0, 0, 0.03)',
                'soft-hover': '0 20px 40px -10px rgba(168, 197, 255, 0.4), 0 8px 16px -4px rgba(0, 0, 0, 0.05)',
                nav: '0 -8px 30px rgba(168, 197, 255, 0.2)',
            },
        },
    },
    plugins: [],
};
